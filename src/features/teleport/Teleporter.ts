import * as THREE from 'three';
import { CONFIG } from '../../config';
import { reportError } from '../../core/debugOverlay';
import { BLAST } from '../../fx/blast/config';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import { registry, type Handoff } from '../../game/registry';
import type { Pose } from '../../world/types';
import { kindOf } from '../flatworld/config';
import { TP } from './config';
import { MeteorRide } from './MeteorRide';
import { destAt, rememberPlaces, distanceLabel, hereAbs, ringWord, resolvePlace, type Dest } from './places';
import { WarpCover } from './WarpCover';
import { len2 } from '../../core/math';

/**
 * T1 hook (Z09-t): the collider chunk around a LOCAL point has its EXACT data (a provisional natural-ground arrival
 * chunk counts for the colliders, not for exact heights: those would route its cold corridors on the main thread).
 * Undefined when the terrain has no isReady (callers keep their own fallback).
 */
function exactIn(ctx: GameContext, x: number, z: number): boolean | undefined {
  const t = ctx.terrain as { exactReady?: (x: number, z: number, r: number) => boolean; isReady?: (x: number, z: number, r: number) => boolean } | undefined;
  if (t?.exactReady) return t.exactReady(x, z, 1);
  return t?.isReady ? t.isReady(x, z, 1) : undefined;
}

/** ASK-T1-mxr31erj · the seen sweep: hold after a warp (ms), one live provider call per step (ms), "slow" call (ms). */
const SEEN_HOLD_MS = 3000;
const SEEN_STEP_MS = 500;
const SEEN_SLOW_MS = 20;

/** Arrival height: the place's own ('auto'), on the ground, metres above the ground, or as a meteor. */
export type AltChoice = 'auto' | 'ground' | 'meteor' | number;

export interface TeleportOpts {
  alt?: AltChoice;
  /** Become foot (G03) at the destination. */
  asFoot?: boolean;
  /** Become this registered playable behind the cover (any Become id: plane.jumbo, fleet.…, hero…). */
  as?: string;
  /** Arrive in a jet whatever you are (map strafe runs, far map cuts). */
  jet?: boolean;
  /** Arrival speed (m/s). */
  speed?: number;
  /** FR-0019: no speed given = a ground vehicle arrives standing still (the `teleport` command); else it rolls in / keeps its speed. */
  rest?: boolean;
  /** Arrival heading (deg, 0 = north): explicit = no "2 km back" offset for flying arrivals. */
  heading?: number;
  /** Arrival LOCAL yaw (explicit, like heading). */
  yaw?: number;
  /** No arrival caption. */
  quiet?: boolean;
  /**
   * G14 bookmarks: land exactly at X Z (no road search, no 2 km run-up) with the heading / speed given (planes
   * asked for the ground still fly in 150 m up: the core plane adapter only spawns in the air).
   */
  exact?: boolean;
  /** Stand on this surface height (ABSOLUTE = local: Y never shifts): a deck, a roof, a bridge (bookmarks). */
  y?: number;
  /**
   * G07: runs at full cover, BEFORE the origin re-centre and the placement (flat worlds swap the world here). Without
   * it, a teleport while a flat world is up brings Earth back first (unless keepFlat).
   */
  beforeAnchor?: () => void;
  /** G07: stay in the flat world (bookmarks saved there: `teleport … flat`). */
  keepFlat?: boolean;
  /** The warp's sub-line instead of "distance · ring · how". */
  coverText?: string;
  /** G13: the warp's big line and icon instead of the destination's (a Try this! preset's title). */
  coverTitle?: string;
  coverIcon?: string;
  /** G13: at full cover, after the flat-world swap, BEFORE the become / origin re-centre / placement (time, weather). */
  onCover?: () => void;
  /** G13: at full cover, AFTER you were placed and the world streamed in, right before the reveal (`busy` is still
   * true): set the scene up out of sight (spawns, traffic, a meteor on its way). */
  beforeReveal?: () => void;
}

/** ctx.features.teleport (G02): any place, any height, any controllable, with a warp in between. */
export interface TeleportApi {
  readonly busy: boolean;
  readonly phase: string;
  /** Start a teleport to a destination; returns the start report ('teleporting to …' / 'error: …'). */
  go(dest: Dest, opts?: TeleportOpts): string;
  /** Spec form: a registry place id (or any place phrase) or ABSOLUTE x/z; resolves when you have control again. */
  teleportTo(target: { placeId?: string; ax?: number; az?: number; name?: string }, opts?: TeleportOpts): Promise<string>;
  /** Resolve a place phrase (ids, old map ids, names, biome keys). */
  resolve(q: string): Dest | null;
  /**
   * G13: one-shot options merged OVER the next go() (whoever calls it: `teleport`, `canopy go`, `chain go`, `hero at`…):
   * a Try this! preset arms its hooks / vehicle, runs its place line, then `disarm()`s. null clears.
   */
  arm?(o: TeleportOpts | null): void;
  /** G13: clear the armed options; true when a go() consumed them since arm(). */
  disarm?(): boolean;
}

type Phase = 'idle' | 'cover' | 'stream' | 'ride';
type Kind = 'plane' | 'air' | 'vehicle' | 'char';

const OWNER = 'teleport';
/** The jets a "jet" arrival becomes (P01 Viper first, the private jet before jets existed). */
const FLY_IN = ['plane.viper', 'jet.viper', 'plane.bizjet'];
const GROUND_GROUPS = new Set(['Cars', 'Trucks', 'Machines', 'Ships']);
const UP = new THREE.Vector3(0, 1, 0);
/** Reused Rapier getter target (stepHold runs every frame for a second). */
const _lv = { x: 0, y: 0, z: 0 };

function blank(): Handoff {
  return { position: new THREE.Vector3(), velocity: new THREE.Vector3(), yaw: 0, pitch: 0, agl: 0, grounded: true };
}

const altText = (m: number) => (m >= 1000 ? `${(m / 1000).toFixed(m % 1000 ? 1 : 0)} km up` : `${Math.round(m)} m up`);

/**
 * G02 · Teleport anywhere. One flow for every entry point (god menu, map, commands, surprise): close menus → warp
 * cover (the Z09 warp until Z09 lands) → re-centre the floating origin on the target → the player waits at the
 * destination while terrain / roads stream in (≤ 3 s) → the arrival pose for what you are: cars rolling at 60 km/h on
 * the nearest road, planes level at cruise (2 km back, facing the place, when high up), the hero hovering, on foot
 * standing / skydiving, ground vehicles at altitude falling with their speed (crash-first) → camera snap → reveal +
 * caption. ☄ meteor: you wait ~280 m aside while the camera rides an F04 rock down a 50° dive into the target, then
 * you stand in the crater. Nothing is gated: no discovery, no mode restrictions.
 */
export class Teleporter implements FeatureSystem, TeleportApi {
  readonly name = OWNER;
  phase: Phase = 'idle';
  /** Game seconds since the warp began to cover (cover + stream). */
  private coverT = 0;
  private dest: Dest | null = null;
  private opts: TeleportOpts = {};
  private t = 0;
  private roadT = 0;
  private kind: Kind = 'vehicle';
  private alt = 0;
  private meteor = false;
  private yaw = 0;
  private explicitYaw = false;
  private speed0 = 0;
  /** How far this jump goes (m). */
  private hop = Infinity;
  /** Target, LOCAL (valid from the anchor on; shifted with the origin). */
  private tx = 0;
  private tz = 0;
  private road: Pose | null = null;
  private roadTried = false;
  /** Z09's ctx.streaming.prepare() resolved for the current anchor (when Z09 exists). */
  private zReady = false;
  /** Seconds left of the local no-damage shield after a ☄ arrival (until T6's vehicle.invincible exists). */
  private shieldT = 0;
  private zSeq = 0;
  /** T1 hook (Z09): streaming timed out: a character arrives 40 m up and the ground streams in under it. */
  private zLate = false;
  private waiters: ((s: string) => void)[] = [];
  private blocked = false;
  /** Z02-b: the warp has finished fading in (opaque) and the anchor runs on the next frame. */
  private opaque = false;
  private holdT = 0;
  private seenT = 1.5;
  private seenX = NaN;
  private seenZ = NaN;
  private seenQueued = false;
  /** ASK-T1-mxr31erj: performance.now() of the last frame the warp was up (the seen sweep holds 3 s after it). */
  private busyAt = -1e9;
  /** ASK-T1-mxr31erj: no live seen-sweep call before this (one per 0.5 s). */
  private seenNextAt = 0;
  private holdSpeed = 0;
  /**
   * ASK-T1-mxr54yl9: before the anchor, behind the opaque warp, the arrival heights are warmed ONE PER FRAME in exact
   * mode (each may route a cold 256 m highway cell on the main thread: 0.1–1 s), so the anchor (shift + place) and the
   * reveal read them from terrain's corridor cache instead of routing all of them in one frame. `anchored` = the warm
   * list was queued for the current target; `warm` = ABSOLUTE x, z pairs (no origin-shift handling needed).
   */
  private anchored = false;
  private warm = new Float64Array(8);
  private warmN = 0;
  private warmI = 0;
  /** T1 hook (Z09-o): performance.now() until which a ground arrival waits for the target's collider chunk (-1 = no wait). */
  private warmWaitUntil = -1;
  /** T1 hook (Z09-q): this teleport holds terrain.setCoarse(true) (anchored at once; released once its chunk is in). */
  private coarseHeld = false;
  /** T1 hook (Z09-r): a timed-out ground arrival keeps one coarse ref past the reveal until its chunk is in (ms, 0 = none). */
  private lingerUntil = 0;
  private lingerAx = 0;
  private lingerAz = 0;
  /** perf span ids (perf.id once in init). */
  private sp = { swap: -1, become: -1, shift: -1, stream: -1, fx: -1, warm: -1, pose: -1, place: -1, snap: -1, ready: -1, road: -1, before: -1, arrived: -1, finish: -1, go: -1, idle: -1, hold: -1, early: -1, wait: -1, reveal: -1, apose: -1 }; // T1 (Z09-s): apose = the anchor's (covered) pose, pose = the reveal's
  private cover: WarpCover | null = null;
  private ride: MeteorRide;
  private rideMax = 0;
  private placeAt = -1;
  private boomed = false;
  private h = blank();
  private tmp = new THREE.Vector3();
  private tmp2 = new THREE.Vector3();
  private offs: (() => void)[] = [];
  /** The last arrival (agent state). */
  last: { id: string; name: string; ax: number; az: number; alt: string; kind: string; ms: number } | null = null;
  private startedAt = 0;
  count = 0;
  /** G13: options armed for the next go() (Try this! presets), and whether a go() took them. */
  private armed: TeleportOpts | null = null;
  private armedUsed = false;

  constructor(private ctx: GameContext) {
    this.ride = new MeteorRide(ctx);
  }

  init(): void {
    const { ctx } = this;
    const sp = this.sp;
    for (const k of Object.keys(sp) as (keyof typeof sp)[]) sp[k] = ctx.perf.id(`teleport.${k}`);
    this.cover = new WarpCover();
    this.offs.push(
      ctx.events.on('originShift', ({ delta }) => {
        this.tx -= delta.x;
        this.tz -= delta.z;
        if (this.road) {
          this.road.position.x -= delta.x;
          this.road.position.z -= delta.z;
        }
        this.ride.shift(delta.x, delta.z);
      }),
      ctx.events.on('meteorImpact', (e) => {
        if (this.phase === 'ride' && e.id === this.ride.id) this.onImpact();
      }),
      ctx.events.on('stateChanged', ({ to }) => {
        if ((to === 'title' || to === 'garage' || to === 'menu') && this.phase !== 'idle') this.abort('the game left driving');
      }),
    );
  }

  // ─────────────────────────────── API ───────────────────────────────
  get busy(): boolean {
    return this.phase !== 'idle';
  }

  resolve(q: string): Dest | null {
    return resolvePlace(this.ctx, q);
  }

  arm(o: TeleportOpts | null): void {
    this.armed = o;
    this.armedUsed = false;
  }

  disarm(): boolean {
    const used = this.armedUsed;
    this.armed = null;
    this.armedUsed = false;
    return used;
  }

  teleportTo(target: { placeId?: string; ax?: number; az?: number; name?: string }, opts?: TeleportOpts): Promise<string> {
    let d: Dest | null = null;
    if (target.placeId) d = this.resolve(target.placeId);
    else if (Number.isFinite(target.ax) && Number.isFinite(target.az)) d = destAt(target.ax!, target.az!, target.name);
    if (!d) return Promise.resolve(`error: unknown place "${target.placeId ?? ''}"`);
    const rep = this.go(d, opts);
    if (rep.startsWith('error')) return Promise.resolve(rep);
    return new Promise((res) => this.waiters.push(res));
  }

  go(dest: Dest, opts: TeleportOpts = {}): string {
    // T1 hook (Z09-q): spans on every teleport-owned path (Z09-q's run: one 5.6 s 'teleport' frame with no sub-span)
    const perf = this.ctx.perf;
    perf.begin(this.sp.go);
    try {
      return this.goNow(dest, opts);
    } finally {
      perf.end(this.sp.go);
    }
  }

  private goNow(dest: Dest, opts: TeleportOpts): string {
    const { ctx } = this;
    if (!dest || !Number.isFinite(dest.ax) || !Number.isFinite(dest.az)) return 'error: bad coordinates';
    // G13: a Try this! preset armed its hooks + vehicle for whichever command warps it (the armed values win; an armed
    // vehicle replaces the line's own "jet" / "foot")
    const armed = this.armed;
    if (armed) {
      this.armed = null;
      this.armedUsed = true;
      const merged: Record<string, unknown> = { ...opts };
      for (const [k, v] of Object.entries(armed)) if (v !== undefined) merged[k] = v;
      opts = merged as TeleportOpts;
      opts.rest = false; // a preset starts moving
      if (armed.as) {
        opts.jet = false;
        opts.asFoot = armed.as === 'foot';
      }
    }
    // G07: the flat world places (flat-studio, …) are entered by the flat world itself (it calls back here)
    const fk = !opts.beforeAnchor && dest.id?.startsWith('flat-') ? kindOf(dest.id) : null;
    // T1 hook (Z12): the flat floors / the vehicle you arrive as may still be on their way: fetch, then go
    const lazy = ctx.lazy;
    const asDef = opts.as && !opts.asFoot ? registry.playable(opts.as) : undefined;
    const need = fk && lazy?.pending('flatworld') ? 'flatworld' : asDef ? lazy?.playableNeeds(asDef) : null;
    if (lazy && need) {
      const to = dest;
      void lazy.load(need, () => {
        const r = this.go(to, opts);
        if (!r.startsWith('error')) return;
        ctx.events.emit('toast', { text: r, ms: 2400 });
        for (const w of this.waiters.splice(0)) w(r);
      });
      return `teleporting to ${to.name}: loading, one moment`;
    }
    const flat = ctx.features.flatworld;
    if (fk) return flat ? flat.enter(fk) : 'error: the flat worlds are not available (switched off, or they could not load)';
    if (opts.y !== undefined && Number.isFinite(opts.y)) dest = { ...dest, ay: opts.y };
    const st0 = ctx.game.state;
    if (st0 === 'garage' || st0 === 'boot') return 'error: cannot teleport now (leave the garage first)';
    try {
      if (ctx.nav?.mapOpen) ctx.nav.closeMap();
      if (ctx.features.god?.isOpen) ctx.features.god.close();
    } catch {
      /* menus */
    }
    if (ctx.game.state === 'paused') ctx.game.resume();
    if (ctx.game.state !== 'driving') ctx.game.play();
    if (ctx.game.state !== 'driving') return 'error: cannot teleport now';
    if (this.phase === 'ride') this.endRide();
    const here = hereAbs(ctx);
    const hh = ctx.control.handoff(this.h);
    this.speed0 = Math.min(60, len2(hh.velocity.x, hh.velocity.z));
    const dx = dest.ax - here.x;
    const dz = dest.az - here.z;
    this.hop = len2(dx, dz);
    const travel = dx * dx + dz * dz > 1 ? Math.atan2(dx, dz) : hh.yaw;
    this.explicitYaw = Number.isFinite(opts.heading) || Number.isFinite(opts.yaw);
    if (Number.isFinite(opts.heading)) this.yaw = Math.PI - (opts.heading! * Math.PI) / 180;
    else if (Number.isFinite(opts.yaw)) this.yaw = opts.yaw!;
    else if (Number.isFinite(dest.heading)) this.yaw = Math.PI - (dest.heading! * Math.PI) / 180;
    else if (Number.isFinite(dest.yaw)) this.yaw = dest.yaw!;
    else this.yaw = travel;
    this.dest = dest;
    this.opts = opts;
    this.meteor = opts.alt === 'meteor';
    if (opts.alt === 'meteor' || opts.alt === 'ground') this.alt = 0;
    else if (typeof opts.alt === 'number' && Number.isFinite(opts.alt)) this.alt = Math.max(0, opts.alt);
    else this.alt = Math.max(0, dest.agl ?? 0);
    this.count++;
    this.startedAt = performance.now();
    const dist = distanceLabel(ctx, dest.ax, dest.az, here);
    const how = this.meteor ? '☄ as a meteor' : this.alt > 0.5 ? `arriving ${altText(this.alt)}` : 'on the ground';
    const ring = dest.ring !== undefined ? ` · ring ${dest.ring} ${ringWord(dest.ring)}` : '';
    this.cover?.show(opts.coverIcon || dest.icon || '📍', opts.coverTitle || dest.name, opts.coverText ?? `${dist}${ring} · ${how}`, TP.coverInMs);
    this.block(true);
    if (this.phase === 'stream' || (this.phase === 'cover' && this.anchored)) {
      // already covered: retarget on the next frame (the sliced anchor runs again for the new target)
      this.phase = 'cover';
      this.opaque = true;
      this.anchored = false;
      this.t = TP.coverInMs / 1000;
    } else if (this.phase !== 'cover') {
      this.phase = 'cover';
      this.t = 0;
      this.coverT = 0;
      this.opaque = false;
      this.anchored = false;
    }
    return `teleporting to ${dest.name} (${dist})${this.meteor ? ' as a meteor: ~6 s ride' : this.alt > 0.5 ? `, ${altText(this.alt)}` : ''}${opts.asFoot ? ' on foot' : ''} · control in ~1–3 s`;
  }

  // ─────────────────────────────── per frame ───────────────────────────────
  /**
   * A ground vehicle's arrival speed (m/s): yours when given, else the place's own when it is a ground place (a sky
   * border's 250 m/s is a jet's: a car put on the ground there rolled in at 900 km/h), capped at maxGroundRoll.
   */
  private groundRoll(d: Dest): number {
    if (this.opts.speed !== undefined) return Math.max(0, this.opts.speed);
    if (this.opts.rest) return 0;
    const own = d.speed && d.speed > 0 && !((d.agl ?? 0) > 5) ? Math.min(d.speed, TP.maxGroundRoll) : 0;
    return own > 0 ? own : TP.groundSpeed;
  }

  update(dt: number): void {
    // ground arrival: a car keeps its 60 km/h for the first second (the driver has not touched the pedals yet)
    if (this.holdT > 0 || this.shieldT > 0) {
      this.ctx.perf.begin(this.sp.hold);
      if (this.holdT > 0) this.stepHold(dt);
      if (this.shieldT > 0) this.stepShield(dt);
      this.ctx.perf.end(this.sp.hold);
    }
    if (this.phase === 'ride') {
      // nobody composes the rig override without the director feature: do it here (once per frame anyway)
      if (!this.ctx.features.director) this.ctx.cameraRig.lateUpdate?.();
    }
  }

  uiUpdate(realDt: number): void {
    const { ctx } = this;
    if (this.lingerUntil > 0) this.stepLinger();
    // Z02-b (T1's IUI.holdCover): while the warp is opaque, ctx.tasks run their 6 ms budget under it and perf flags
    // stalls as invisible ('· behind the fade'). On from the full fade-in to the reveal frame (released on the frame
    // after it: the fade-out starts opaque). The ☄ ride is on camera: no hold there.
    ctx.ui.holdCover?.(OWNER, this.phase === 'stream' || (this.phase === 'cover' && this.opaque));
    if (this.phase === 'idle') {
      ctx.perf.begin(this.sp.idle);
      this.sampleSeen(realDt);
      ctx.perf.end(this.sp.idle);
      return;
    }
    this.busyAt = performance.now();
    if (ctx.game.state !== 'driving') return; // paused behind the cover: wait
    this.t += Math.min(0.1, realDt);
    if (this.phase !== 'ride') this.coverT += Math.min(0.1, realDt);
    if (this.phase === 'cover') {
      if (this.t < TP.coverInMs / 1000) return;
      if (!this.opaque) {
        // perf judges an interval covered only when the cover was up at BOTH of its ends: flag the warp one frame
        // BEFORE the anchor, so the anchor's own stall (origin shift, become, place, fx clear) counts as invisible
        this.opaque = true;
        ctx.ui.holdCover?.(OWNER, true);
        return;
      }
      // ASK-T1-mxr54yl9: the arrival heights first, one per frame (nothing moves meanwhile), then the anchor
      if (!this.anchored) {
        this.anchored = true;
        // T1 hook (Z09-n): the workers start on the arrival now, not after the warm frames (anchor → prepare again)
        const d = this.dest;
        ctx.perf.begin(this.sp.early);
        if (d && !this.opts.beforeAnchor) ctx.streaming?.early?.(d.ax, d.az, { radius: TP.readyRadius, air: this.kind === 'plane' || this.alt > 0.5 });
        this.queueWarms();
        ctx.perf.end(this.sp.early);
      }
      if (this.warmI < this.warmN) {
        // T1 hook (Z09-o/p): each arrival height from its collider chunk (isReady asks a worker for it) instead of
        // exact main-thread routing (Z09-p GPU run: teleport.warm = 8.6 s of hitch frames, 400-1300 ms each); the old
        // warm frame only for the points still missing at the deadline
        if (this.warmWaitUntil > 0 && this.dest) {
          const o = ctx.origin.offset;
          const wi = this.warmI * 2;
          let have = false;
          ctx.perf.begin(this.sp.wait);
          try {
            have = !!exactIn(ctx, this.warm[wi] - o.x, this.warm[wi + 1] - o.z); // Z09-t: exact data
          } catch {
            have = false;
          }
          ctx.perf.end(this.sp.wait);
          if (have) {
            this.warmI++;
            return;
          }
          if (performance.now() < this.warmWaitUntil) return;
        }
        try {
          this.warmOne();
        } catch (err) {
          reportError('[teleport] warm failed', err);
        }
        return;
      }
      try {
        this.anchor();
      } catch (err) {
        reportError('[teleport] anchor failed', err);
      }
      this.phase = 'stream';
      this.t = 0;
      return;
    }
    if (this.phase === 'stream') {
      ctx.perf.begin(this.sp.ready);
      const ready = this.ready(realDt);
      ctx.perf.end(this.sp.ready);
      this.cover?.progress(ready ? 1 : Math.min(0.92, this.t / TP.maxWaitS));
      // FR-0009: a fast-preroll take arrives after a fixed game time, however fast the machine streamed
      const steady = ctx.engine.filming ? (ctx.features.filming?.arrivalS ?? 0) : 0;
      if ((ready && this.t >= TP.minHoldS && this.coverT >= steady) || this.t >= TP.maxWaitS) {
        try {
          this.arrive();
        } catch (err) {
          reportError('[teleport] arrival failed', err);
          this.finish(`error: arrival failed (${(err as Error)?.message ?? err})`);
        }
      }
      return;
    }
    if (this.phase === 'ride') {
      // the rock vanished without its impact (cancelled): the blast is ours then
      if (this.ride.hit && !this.boomed) {
        this.boomed = true;
        this.boomHere(false);
      }
      if (this.placeAt >= 0 && this.ride.hit && this.ride.after >= this.placeAt) {
        this.placeAt = -1;
        this.placeInCrater();
      }
      if (!this.ride.active || this.t > this.rideMax) this.endRide();
    }
  }

  // ─────────────────────────────── the flow ───────────────────────────────
  /**
   * At full cover (after the warm frames): swap worlds, become what was asked, re-centre the origin, start the
   * streaming at the target, clear the old place's fx, park the player at the destination, snap the camera.
   */
  private anchor(): void {
    const { ctx } = this;
    const d = this.dest;
    if (!d) return;
    const perf = ctx.perf;
    const sp = this.sp;
    perf.begin(sp.swap);
    // G07: flat worlds swap the world here, behind the cover; any other teleport out of one brings Earth back first
    try {
      if (this.opts.beforeAnchor) this.opts.beforeAnchor();
      else if (!this.opts.keepFlat) ctx.features.flatworld?.restoreEarth();
    } catch (err) {
      reportError('[teleport] world swap failed', err);
    }
    // G13: a preset's time / weather / clean slate, out of sight
    const oc = this.opts.onCover;
    if (oc) {
      this.opts.onCover = undefined;
      try {
        oc();
      } catch (err) {
        reportError('[teleport] onCover failed', err);
      }
    }
    perf.end(sp.swap);
    perf.begin(sp.become);
    if (this.opts.asFoot && ctx.control.active.id !== 'foot' && registry.playable('foot')) void ctx.control.become('foot');
    const as = this.opts.as;
    if (as && !this.opts.asFoot && ctx.control.active.id !== as && registry.playable(as)) void ctx.control.become(as, { agl: this.alt });
    if (this.opts.jet && ctx.game.mode !== 'plane') {
      const j = FLY_IN.find((id) => registry.playable(id));
      if (j) void ctx.control.become(j, { agl: Math.max(this.alt, TP.minPlaneAgl) });
    }
    this.kind = this.kindNow();
    perf.end(sp.become);
    perf.begin(sp.shift);
    // floating origin: re-centre on the target before anything moves there (no 40 km local coordinates)
    let o = ctx.origin.offset;
    let tx = d.ax - o.x;
    let tz = d.az - o.z;
    if (len2(tx, tz) > TP.recentreDist) {
      const step = CONFIG.world.originShiftStep || 128;
      const sx = Math.round(tx / step) * step;
      const sz = Math.round(tz / step) * step;
      if (sx || sz) ctx.origin.shift(sx, sz);
      o = ctx.origin.offset;
      tx = d.ax - o.x;
      tz = d.az - o.z;
    }
    this.tx = tx;
    this.tz = tz;
    this.road = null;
    this.roadTried = false;
    this.roadT = 0;
    perf.end(sp.shift);
    perf.begin(sp.stream);
    this.prepareStreaming(d.ax, d.az);
    perf.end(sp.stream);
    perf.begin(sp.fx);
    try {
      // the old place's fires and smoke would hang in the air here; a short hop stays in the same scene (FR-0019)
      if (this.hop > TP.sameSceneM || !ctx.fx.carMoved) ctx.fx.clearAll();
      else ctx.fx.carMoved();
    } catch {
      /* fx */
    }
    perf.end(sp.fx);
    perf.begin(sp.apose);
    const h = this.h;
    // ☄: wait aside (out of the rock's path, the near-miss launch and the blast wave) while the camera rides it
    const aside = this.meteor ? this.anchorAside() : null;
    if (this.kind === 'plane') {
      this.airPose(h);
      if (aside) h.position.set(aside.x, this.ground(aside.x, aside.z) + h.agl, aside.z);
    } else if (aside) this.standAt(h, aside.x, aside.z, 0);
    else this.standAt(h, this.tx, this.tz, 0);
    perf.end(sp.apose);
    perf.begin(sp.place);
    ctx.control.place(h);
    perf.end(sp.place);
    perf.begin(sp.snap);
    try {
      ctx.cameraRig.snap();
    } catch {
      /* camera */
    }
    perf.end(sp.snap);
  }

  /**
   * ASK-T1-mxr54yl9: the heights the arrival will ask for (ABSOLUTE): the target, and an air arrival's run-up point
   * (airPose: `back` m behind it). Not for a flat world being entered (its own ground) or a ☄ ride (the rock's crater).
   */
  private queueWarms(): void {
    this.warmN = 0;
    this.warmI = 0;
    this.warmWaitUntil = -1;
    const d = this.dest;
    if (!d || this.opts.beforeAnchor || this.meteor || !this.ctx.terrain?.setExact) return;
    // T1 hook (Z09-q): no warm at all: anchor now on coarse heights, the stream phase waits for the chunks (TP.anchorCoarse)
    if (TP.anchorCoarse && this.ctx.streaming?.early && this.ctx.terrain.setCoarse) {
      this.holdCoarse(true);
      return;
    }
    this.queueWarm(d.ax, d.az);
    // T1 hook (Z09-o/p): arrivals with ctx.streaming.early wait for the collider chunks first (see uiUpdate); air ones
    // shorter (no ground collider gates their reveal, so a long wait would only add time)
    const groundArrival = this.alt <= 0.5 && !this.opts.jet && this.ctx.game.mode !== 'plane' && !(this.opts.as && registry.playable(this.opts.as)?.air);
    const waitMs = groundArrival ? TP.warmWaitMs : TP.airWarmWaitMs;
    this.warmWaitUntil = this.ctx.streaming?.early && !!this.ctx.terrain?.isReady && waitMs > 0 ? performance.now() + waitMs : -1;
    const back = this.alt > 0.5 && !this.explicitYaw && !this.opts.exact ? Math.max(TP.airBack, this.alt * TP.backK) : 0;
    if (back > 0) this.queueWarm(d.ax - Math.sin(this.yaw) * back, d.az - Math.cos(this.yaw) * back);
  }

  /** T1 hook (Z09-q): take / release this teleport's terrain coarse hold (ref-counted in terrain: one count at most). */
  private holdCoarse(on: boolean): void {
    if (on === this.coarseHeld) return;
    this.coarseHeld = on;
    try {
      this.ctx.terrain?.setCoarse?.(on);
    } catch {
      /* terrain */
    }
  }

  private queueWarm(ax: number, az: number): void {
    if (this.warmN >= this.warm.length / 2) return;
    this.warm[this.warmN * 2] = ax;
    this.warm[this.warmN * 2 + 1] = az;
    this.warmN++;
  }

  /**
   * One arrival height in EXACT mode, in its own frame: terrain routes the cold highway cell under it now (behind the
   * warp), so the anchor's place and the reveal read it from the corridor cache instead of routing in their frame.
   */
  private warmOne(): void {
    const { ctx } = this;
    const i = this.warmI++;
    const t = ctx.terrain;
    const o = ctx.origin.offset;
    ctx.perf.begin(this.sp.warm);
    t?.setExact?.(true);
    try {
      this.ground(this.warm[i * 2] - o.x, this.warm[i * 2 + 1] - o.z);
    } finally {
      t?.setExact?.(false);
      ctx.perf.end(this.sp.warm);
    }
  }

  /**
   * Z09 (`ctx.streaming`, contract IStreaming in game/contracts.ts): boosted, prioritised streaming at the target. Called
   * once per teleport at full cover, AFTER our own origin re-centre (Z09's finds the target within 1 km: no second
   * shift); its promise (ready or timed out) is one more "ready" signal next to terrain.isReady.
   */
  private prepareStreaming(ax: number, az: number): void {
    this.zReady = false;
    this.zLate = false;
    const s = this.ctx.streaming;
    if (!s) return;
    const seq = ++this.zSeq;
    const done = (r?: { timedOut?: boolean }): void => {
      if (seq !== this.zSeq) return;
      this.zReady = true;
      this.zLate = !!r?.timedOut; // T1 hook (Z09): the ground did not make it in time
    };
    try {
      s.prepare(ax, az, { radius: TP.readyRadius, air: this.kind === 'plane' || this.alt > 0.5 }).then(done, done);
    } catch {
      /* streaming */
    }
  }

  private kindNow(): Kind {
    const { ctx } = this;
    if (ctx.game.mode === 'plane') return 'plane';
    const def = registry.playable(ctx.control.active.id);
    if (def?.air) return 'air';
    if (ctx.game.mode === 'car' || (def && GROUND_GROUPS.has(def.group))) return 'vehicle';
    return 'char';
  }

  private ground(x: number, z: number): number {
    try {
      const g = this.ctx.world.groundHeightAt(x, z);
      return Number.isFinite(g) ? g : 0;
    } catch {
      return 0;
    }
  }

  private wet(x: number, z: number): boolean {
    try {
      return this.ctx.world.isDeepWater(x, z) || this.ctx.terrain?.waterAt?.(x, z) != null;
    } catch {
      return false;
    }
  }

  /** Standing / parked at (x, z): on the place's own deck when it has one, else on the ground. */
  private standAt(h: Handoff, x: number, z: number, speed: number, y?: number): void {
    const deck = y !== undefined && Number.isFinite(y);
    h.position.set(x, deck ? y! + 0.35 : this.ground(x, z), z);
    // a known deck height: put it ON the deck (grounded = the lowest surface, the street under a bridge)
    h.grounded = !deck;
    h.agl = 0;
    h.yaw = this.yaw;
    h.pitch = 0;
    h.velocity.set(Math.sin(this.yaw) * speed, 0, Math.cos(this.yaw) * speed);
  }

  /** Flying arrival: level at the height asked (planes ≥ 120 m), 2 km back facing the place when high up. */
  private airPose(h: Handoff): void {
    const { ctx } = this;
    const plane = this.kind === 'plane';
    let agl = this.alt > 0.5 ? this.alt : plane ? TP.planeGroundAgl : 0;
    if (plane) agl = Math.max(agl, TP.minPlaneAgl);
    const back = this.alt > 0.5 && !this.explicitYaw && !this.opts.exact ? Math.max(TP.airBack, this.alt * TP.backK) : 0;
    const yaw = this.yaw;
    const x = this.tx - Math.sin(yaw) * back;
    const z = this.tz - Math.cos(yaw) * back;
    // agl over the ground under you; never below a mountain / wonder base at the place itself
    const gb = this.ground(x, z);
    const y = Math.max(gb + agl, this.ground(this.tx, this.tz) + Math.min(agl, 300));
    h.position.set(x, y, z);
    h.agl = y - gb; // planes spawn by agl over the ground under them
    h.grounded = h.agl < 0.5;
    h.yaw = yaw;
    h.pitch = 0;
    const def = registry.playable(ctx.control.active.id);
    const cruise = def?.cruise ?? (plane ? 110 : 0);
    const want = this.opts.speed ?? (plane ? Math.max(this.dest?.speed ?? 0, cruise) : this.alt > 0.5 ? cruise : 0);
    const sp = Math.max(0, want);
    h.velocity.set(Math.sin(yaw) * sp, 0, Math.cos(yaw) * sp);
  }

  /** Ready to reveal: colliders around the target, and (cars arriving on the ground) a road found or given up. */
  private ready(dt: number): boolean {
    const { ctx } = this;
    let ok = true;
    try {
      ok = this.zReady || (ctx.terrain?.isReady ? ctx.terrain.isReady(this.tx, this.tz, TP.readyRadius) : true);
    } catch {
      ok = true;
    }
    // T1 hook (Z09-q): a ground arrival's chunk is in: exact heights again (they read the chunk now, no routing)
    if (this.coarseHeld && this.kind !== 'plane' && this.alt <= 0.5 && exactIn(ctx, this.tx, this.tz)) this.holdCoarse(false); // Z09-t: exact
    if (this.kind === 'vehicle' && this.alt <= 0.5 && !this.meteor && !this.opts.exact && !this.dest?.road && !this.road) {
      this.roadT -= dt;
      if (this.roadT <= 0) {
        this.roadT = 0.2;
        this.road = this.findRoad();
        this.roadTried = true;
      }
      if (!this.road && this.t < 1.6) ok = false;
    }
    // T5 hook (Z02, ASK-T1 hitch tour): highways stream in 2–6 ms slices now (no 120 ms catch-up frame): a car
    // arriving on a routed road waits for that deck and its colliders (isReady pins them)
    if (ok && this.kind === 'vehicle' && this.alt <= 0.5 && !this.meteor && ctx.highways?.isReady) {
      const rp = this.road?.position;
      if (rp ? !ctx.highways.isReady(rp.x, rp.z, 40) : this.dest?.road && !ctx.highways.isReady(this.tx, this.tz, 40)) ok = false;
    }
    // Z02-b (T1): and the destination renders smoothly (3 calm frames in a row): the arrival streaming spikes
    // (highways ~125 ms, structures ~270 ms) stay under the warp. Capped by maxWaitS (SwiftShader is never calm).
    if (ok && ctx.engine.calmFrames < 3) ok = false;
    return ok;
  }

  /** A road at the destination: the city's streets in the city, else the nearest routed highway / country road. */
  private findRoad(): Pose | null {
    const { ctx } = this;
    const d = this.dest;
    if (!d) return null;
    const pos = this.tmp.set(this.tx, this.ground(this.tx, this.tz), this.tz);
    const B = CONFIG.world.cityBounds;
    const m = 150;
    const inCity = d.ax > B.minX - m && d.ax < B.maxX + m && d.az > B.minZ - m && d.az < B.maxZ + m;
    try {
      const p = inCity ? ctx.world.findRespawn(pos, this.yaw) : ctx.highways?.findRespawn?.(pos, this.yaw, TP.roadSearch) ?? null;
      // a copy: shifted with the origin while we wait
      return p ? { position: { x: p.position.x, y: p.position.y, z: p.position.z }, yaw: p.yaw } : null;
    } catch {
      return null;
    }
  }

  /** The reveal: the final pose for what you are, then the cover goes. */
  private arrive(): void {
    const { ctx } = this;
    const d = this.dest!;
    if (this.meteor) {
      if (this.startRide()) return;
      // no F04 rock to ride: the blast goes off first, while you still wait aside (out of its pressure wave), then
      // you stand at its centre in the smoke, shielded
      this.boomHere(false);
    }
    // T1 hook (Z09-q): ground arrivals place on exact heights (the chunk's; timed out = routed now, the old warm cost);
    // flying ones keep coarse heights through their pose (a few metres off at 500 m AGL is nothing)
    // Z09-r: ... but only once the chunk is in. A timed-out one (8 of 14 ground hops in the Z09-r GPU run) routed and
    // sampled the landmark pads cold here = 400-720 ms `teleport.pose` frames: it keeps coarse heights instead (the
    // car is frozen until its colliders exist and unfreeze() ray-snaps it onto the real ground; on foot = +40 m drop)
    if (this.kind !== 'plane' && this.alt <= 0.5 && (!TP.coarseOnTimeout || this.chunkIn())) this.holdCoarse(false);
    const h = this.h;
    const perf = ctx.perf;
    const sp = this.sp;
    perf.begin(sp.pose);
    let roll = 0;
    if (this.kind === 'plane' || (this.kind === 'air' && this.alt > 0.5)) this.airPose(h);
    else if (this.alt > 0.5) {
      // dropped above the place itself with the speed you had: crash-first (cars fall, on foot = skydive)
      const g = this.ground(this.tx, this.tz);
      h.position.set(this.tx, g + this.alt, this.tz);
      h.agl = this.alt;
      h.grounded = false;
      h.yaw = this.yaw;
      h.pitch = 0;
      const sp = this.opts.speed ?? (this.opts.rest && this.kind === 'vehicle' ? 0 : this.speed0);
      h.velocity.set(Math.sin(this.yaw) * sp, 0, Math.cos(this.yaw) * sp);
    } else if (this.kind === 'vehicle') {
      perf.begin(sp.road);
      const p = this.meteor || this.opts.exact || (d.road && d.ay !== undefined && d.yaw !== undefined) ? null : this.road ?? (this.roadTried ? null : this.findRoad());
      perf.end(sp.road);
      roll = this.meteor && this.opts.speed === undefined ? 0 : this.groundRoll(d);
      if (p) {
        this.yaw = p.yaw;
        this.standAt(h, p.position.x, p.position.z, roll, p.position.y);
      } else this.standAt(h, this.tx, this.tz, roll, d.ay);
    } else {
      this.standAt(h, this.tx, this.tz, this.opts.speed ?? 0, d.ay);
      // T1 hook (Z09): no ground collider yet (timed out): 40 m above the height function, the ground arrives under you
      if (this.zLate && d.ay === undefined && ctx.terrain?.isReady && !ctx.terrain.isReady(this.tx, this.tz, 16)) {
        h.position.y += 40;
        h.agl = 40;
        h.grounded = false;
      }
    }
    perf.end(sp.pose);
    perf.begin(sp.place);
    ctx.control.place(h);
    if (this.kind === 'vehicle' && this.alt > 0.5) this.liftCar(h);
    perf.end(sp.place);
    this.holdT = 0; // a roll-in of the jump before never pushes this one
    if (this.kind === 'vehicle' && roll > 0.5 && this.alt <= 0.5 && ctx.game.mode === 'car') {
      this.holdT = TP.holdS;
      this.holdSpeed = roll;
    }
    // T1 hook (Z09-r): chunk still missing: the frames after the reveal (camera AGL, vehicle, props near the focus)
    // would route the cold cell exactly on the main thread: one coarse ref lingers until the chunk is in (uiUpdate)
    if (this.coarseHeld && this.kind !== 'plane' && this.alt <= 0.5 && TP.coarseLingerS > 0 && this.lingerUntil === 0 && !this.chunkIn()) {
      const o = ctx.origin.offset;
      this.lingerAx = h.position.x + o.x;
      this.lingerAz = h.position.z + o.z;
      this.lingerUntil = performance.now() + TP.coarseLingerS * 1000;
      ctx.terrain?.setCoarse?.(true);
    }
    this.holdCoarse(false);
    if (this.meteor) this.protect();
    perf.begin(sp.reveal);
    this.reveal();
    perf.end(sp.reveal);
  }

  /** T1 hook (Z09-r): drop the post-reveal coarse ref once the arrival's chunk is in (or after TP.coarseLingerS). */
  private stepLinger(): void {
    const o = this.ctx.origin.offset;
    let done = performance.now() >= this.lingerUntil;
    if (!done) {
      try {
        done = exactIn(this.ctx, this.lingerAx - o.x, this.lingerAz - o.z) ?? true; // Z09-t: exact data
      } catch {
        done = true;
      }
    }
    if (!done) return;
    this.lingerUntil = 0;
    try {
      this.ctx.terrain?.setCoarse?.(false);
    } catch {
      /* terrain */
    }
  }

  /** T1 hook (Z09-r): the target's collider chunk is loaded (exact heights read it: no routing, no pad cells). */
  private chunkIn(): boolean {
    try {
      return exactIn(this.ctx, this.tx, this.tz) ?? true; // Z09-t: exact data, not a provisional chunk
    } catch {
      return true;
    }
  }

  /** Cars dropped from altitude: the vehicle's reset snaps onto the ground, so lift the chassis back up. */
  private liftCar(h: Handoff): void {
    const { ctx } = this;
    if (ctx.game.mode !== 'car') return;
    const b = ctx.vehicle.chassis;
    if (!b || !b.isEnabled()) return; // still frozen (terrain not there): it lands on the ground instead
    try {
      b.setTranslation({ x: h.position.x, y: h.position.y, z: h.position.z }, true);
      b.setLinvel({ x: h.velocity.x, y: h.velocity.y, z: h.velocity.z }, true);
    } catch {
      /* body gone */
    }
  }

  private stepHold(dt: number): void {
    const { ctx } = this;
    const b = ctx.vehicle.chassis;
    if (ctx.game.mode !== 'car' || !b || ctx.vehicle.state.exploded) {
      this.holdT = 0;
      return;
    }
    if (!b.isEnabled()) return; // frozen until the ground is there: the second starts once it rolls
    this.holdT -= dt;
    const inp = ctx.input.state;
    if (inp.brake > 0.05 || inp.handbrake || inp.throttle > 0.05) {
      this.holdT = 0; // the driver took over
      return;
    }
    const f = ctx.vehicle.state.forward;
    const v = b.linvel(_lv);
    const vf = v.x * f.x + v.z * f.z;
    const k = this.holdSpeed - vf;
    if (k > 0.05) b.setLinvel({ x: v.x + f.x * k, y: v.y, z: v.z + f.z * k }, true);
  }

  /**
   * Spec `invincibleS`: you take no damage for a moment after a ☄ arrival. T6's `vehicle.invincible(s)` when it
   * exists (asked), else a local shield: the tyres re-inflate while it lasts. Planes / characters: nothing there can
   * hurt them (the walker is invincible).
   */
  private protect(): void {
    const { ctx } = this;
    this.shieldT = 0;
    if (ctx.game.mode !== 'car') return;
    try {
      ctx.vehicle.repairTyres?.();
      if (ctx.vehicle.invincible) ctx.vehicle.invincible(TP.invincibleS);
      else this.shieldT = TP.invincibleS; // TODO(G02-b): T6's vehicle.invincible replaces this shield
    } catch (err) {
      reportError('[teleport] arrival shield failed', err);
    }
  }

  private stepShield(dt: number): void {
    const v = this.ctx.vehicle;
    this.shieldT -= dt;
    if (this.ctx.game.mode !== 'car' || v.state.exploded) {
      this.shieldT = 0;
      return;
    }
    if (v.state.flatTyres) v.repairTyres?.();
  }

  private reveal(fromRide = false): void {
    const { ctx } = this;
    const d = this.dest!;
    // G13: the preset sets its scene up while the cover is still up (you are placed, the world is streamed)
    const perf = ctx.perf;
    const sp = this.sp;
    const br = this.opts.beforeReveal;
    if (br) {
      this.opts.beforeReveal = undefined;
      perf.begin(sp.before);
      try {
        br();
      } catch (err) {
        reportError('[teleport] beforeReveal failed', err);
      }
      perf.end(sp.before);
    }
    // after the ride the rig blends home from the crater shot by itself (a snap would cut it)
    if (!fromRide) {
      perf.begin(sp.snap);
      try {
        ctx.cameraRig.snap();
      } catch {
        /* camera */
      }
      perf.end(sp.snap);
    }
    this.cover?.hide(TP.coverOutMs);
    const ms = Math.round(performance.now() - this.startedAt);
    const altS = this.meteor ? 'meteor' : this.alt > 0.5 ? String(Math.round(this.alt)) : 'ground';
    this.last = { id: d.id ?? '', name: d.name, ax: Math.round(d.ax), az: Math.round(d.az), alt: altS, kind: this.kind, ms };
    if (!this.opts.quiet) {
      const where = d.ring !== undefined ? `ring ${d.ring} · ${ringWord(d.ring)}` : d.blurb ?? '';
      const roll = this.groundRoll(d);
      const how = this.meteor ? 'arrived as a meteor' : this.alt > 0.5 ? altText(this.alt) : this.kind === 'vehicle' && roll > 1 ? `rolling at ${Math.round(roll * 3.6)} km/h` : 'on the ground';
      this.cover?.caption(d.icon || '📍', d.name, [where, how].filter(Boolean).join(' · '), TP.captionS);
    }
    const at = new THREE.Vector3();
    try {
      ctx.control.handoff(this.h);
      at.copy(this.h.position);
    } catch {
      at.set(this.tx, this.ground(this.tx, this.tz), this.tz);
    }
    perf.begin(sp.arrived);
    ctx.events.emit('teleport.arrived', { position: at, id: d.id ?? '', ax: d.ax, az: d.az, alt: altS, kind: this.kind, ms });
    perf.end(sp.arrived);
    perf.begin(sp.finish);
    this.finish(`arrived at ${d.name}${this.alt > 0.5 ? `, ${altText(this.alt)}` : ''} in ${(ms / 1000).toFixed(1)} s`);
    perf.end(sp.finish);
  }

  private finish(report: string): void {
    this.holdCoarse(false); // T1 hook (Z09-q): never leave terrain coarse (abort / error / ride paths)
    this.phase = 'idle';
    this.t = 0;
    this.block(false);
    const w = this.waiters;
    this.waiters = [];
    for (const f of w) f(report);
  }

  private abort(why: string): void {
    if (this.phase === 'ride') this.endRide();
    this.cover?.hide(0);
    this.ctx.ui.holdCover?.(OWNER, false); // the warp is gone at once (a normal reveal releases on the next frame)
    this.finish(`error: teleport cancelled (${why})`);
  }

  private block(on: boolean): void {
    if (on === this.blocked) return;
    this.blocked = on;
    this.ctx.game.blockInput(OWNER, on);
  }

  // ─────────────────────────────── ☄ meteor arrival ───────────────────────────────
  /** A spot ~280 m to the side of the impact, on dry land when possible. */
  private anchorAside(): { x: number; z: number } {
    // beyond F01's glass range: the wave of the impact is queued by the distance at the flash and would hit you in
    // the crater otherwise (a dent + a burst tyre right after you climbed out)
    const r = Math.max(TP.meteorAnchor, (BLAST.glassRange || 0) + 30);
    const sx = Math.cos(this.yaw);
    const sz = -Math.sin(this.yaw);
    const cands = [
      [this.tx + sx * r, this.tz + sz * r],
      [this.tx - sx * r, this.tz - sz * r],
      [this.tx - Math.sin(this.yaw) * r, this.tz - Math.cos(this.yaw) * r],
    ];
    for (const [x, z] of cands) if (!this.wet(x, z)) return { x, z };
    return { x: cands[0][0], z: cands[0][1] };
  }

  /** The reveal opens on the ride: an F04 rock from 3 km on a 50° dive, the camera on its back. */
  private startRide(): boolean {
    const { ctx } = this;
    const M = ctx.features.meteors;
    if (!M) return false;
    const T = this.tmp2.set(this.tx, this.ground(this.tx, this.tz), this.tz);
    // compass heading the rock comes FROM = behind your travel direction (it flies the way you were going)
    const travelDeg = 180 - (this.yaw * 180) / Math.PI;
    const from = (((travelDeg + 180) % 360) + 360) % 360;
    const size = (['small', 'big', 'giant'] as const).find((s) => s === TP.meteorSize) ?? 'big';
    let id = 0;
    try {
      id = M.drop({ target: T, size, from, angle: TP.meteorAngle, eta: TP.meteorEta, breakup: false, source: 'teleport' });
    } catch (err) {
      reportError('[teleport] meteor drop failed', err);
      id = 0;
    }
    if (!id || !this.ride.start(id, T, TP.meteorEta)) return false;
    ctx.cameraRig.setOverride?.(this.ride);
    this.phase = 'ride';
    this.t = 0;
    this.rideMax = TP.meteorEta / Math.max(0.2, ctx.engine.timeScale) + TP.meteorAfter + 6;
    this.placeAt = 0.25;
    this.boomed = false;
    this.cover?.hide(TP.coverOutMs);
    ctx.events.emit('vibrate', { pattern: [30, 40, 30] });
    return true;
  }

  private onImpact(): void {
    if (this.boomed) return;
    this.boomed = true;
    this.ride.impact();
    this.boomHere(true);
  }

  /** The teleport's own share of the impact: D01 within 40 m + bullet time (`rock`: F04 did the blast + crater). */
  private boomHere(rock: boolean): void {
    const { ctx } = this;
    const p = this.tmp.set(this.tx, this.ground(this.tx, this.tz) + 1, this.tz);
    try {
      if (!rock) {
        // no rock rode in: the blast is ours (F01 tiered blast when present, else the classic fireball)
        if (ctx.fx.blast) ctx.fx.blast({ position: p, tier: 'huge', radius: TP.meteorRadius, impulse: TP.meteorImpulse, normal: UP, source: 'teleport' });
        else {
          ctx.fx.explosionEx?.({ position: p, radius: 22, kind: 'impact', nearSurface: 'ground', light: true });
          ctx.events.emit('explosion', { position: p.clone(), radius: TP.meteorRadius, force: 1.6 });
        }
      } else ctx.damage?.apply({ position: p, radius: TP.meteorRadius, impulse: TP.meteorImpulse, kind: 'explosion', source: 'teleport' });
    } catch (err) {
      reportError('[teleport] impact failed', err);
    }
    ctx.game.slowMo(0.3, 1.2);
    ctx.events.emit('vibrate', { pattern: [80, 30, 140] });
  }

  /** You climb out of the crater: placed after the blast impulse went through (the player takes no hit). */
  private placeInCrater(): void {
    const { ctx } = this;
    const h = this.h;
    if (this.kind === 'plane') {
      // planes burst out of the smoke, low and fast, the way the rock was going
      const g = this.ground(this.tx, this.tz);
      h.position.set(this.tx + Math.sin(this.yaw) * 120, g + TP.planeGroundAgl, this.tz + Math.cos(this.yaw) * 120);
      h.agl = TP.planeGroundAgl;
      h.grounded = false;
      h.yaw = this.yaw;
      h.pitch = 0;
      const sp = Math.max(registry.playable(ctx.control.active.id)?.cruise ?? 110, 60);
      h.velocity.set(Math.sin(this.yaw) * sp, 0, Math.cos(this.yaw) * sp);
    } else this.standAt(h, this.tx, this.tz, 0);
    try {
      ctx.control.place(h);
    } catch (err) {
      reportError('[teleport] crater placement failed', err);
    }
    this.protect();
  }

  private endRide(): void {
    const { ctx } = this;
    if (this.placeAt >= 0) {
      this.placeAt = -1;
      this.placeInCrater();
    }
    if (ctx.cameraRig.override === this.ride) ctx.cameraRig.setOverride?.(null, this.ride.blendOut);
    this.ride.stop();
    if (this.phase === 'ride') this.reveal(true);
  }

  // ─────────────────────────────── agent ───────────────────────────────
  json(): Record<string, unknown> {
    return { busy: this.busy, phase: this.phase, to: this.dest?.name ?? null, count: this.count, last: this.last };
  }

  /** G02-c: every few km you move, remember the places listed around you (an id from `places` keeps working). */
  private sampleSeen(realDt: number): void {
    this.seenT -= realDt;
    if (this.seenT > 0 || this.seenQueued) return;
    this.seenT = 4;
    const ctx = this.ctx;
    if (ctx.game.state === 'boot') return;
    // right after an arrival the providers are cold (and held at their old lists): sample once the area has streamed
    if (ctx.streaming?.quiet) {
      this.seenT = 1;
      return;
    }
    const here = hereAbs(ctx);
    if (Number.isFinite(this.seenX) && len2(here.x - this.seenX, here.z - this.seenZ) < 2500) return;
    this.seenX = here.x;
    this.seenZ = here.z;
    this.seenQueued = true;
    // ASK-T1-mxr2b6jk: ONE place source per task call (allPlaces in one fn was a 0.6 s unsliceable task after jumps).
    // ASK-T1-mxr31erj: and never under a warp / an arrival: held while busy or streaming quiet and 3 s after it, one live
    // call per 0.5 s; a source whose last call was slow lends its LAST list (the Catalog sweep keeps it fresh).
    let i = 0;
    ctx.tasks.enqueue(OWNER + '.seen', () => {
      const now = performance.now();
      if (this.phase !== 'idle' || ctx.streaming?.quiet) {
        this.busyAt = now;
        return false;
      }
      if (now < this.busyAt + SEEN_HOLD_MS || now < this.seenNextAt) return false;
      const n = registry.placeSourceCount();
      while (i < n) {
        const k = i++;
        try {
          const last = registry.placeSourceLast(k);
          if (k > 0 && last && registry.placeSourceMs(k) >= SEEN_SLOW_MS) {
            rememberPlaces(last); // no call: walk on
            continue;
          }
          rememberPlaces(registry.placeSource(k, ctx));
        } catch {
          /* provider */
        }
        if (k > 0) this.seenNextAt = performance.now() + SEEN_STEP_MS;
        break;
      }
      if (i < n) return false;
      this.seenQueued = false;
      return true;
    }, -1);
  }

  dispose(): void {
    this.ctx.tasks.cancel(OWNER + '.seen');
    if (this.phase !== 'idle') this.abort('unloaded');
    if (this.lingerUntil > 0) {
      this.lingerUntil = 0;
      this.ctx.terrain?.setCoarse?.(false); // T1 hook (Z09-r): never leave terrain coarse
    }
    this.ctx.ui.holdCover?.(OWNER, false); // no uiUpdate after this: never leave the tasks budget / perf flag on
    for (const f of this.offs) f();
    this.offs.length = 0;
    this.cover?.dispose();
    this.cover = null;
  }
}

/** A registry place by id → destination (the menu's cards run it directly). */
export function placeDest(ctx: GameContext, id: string): Dest | null {
  // ASK-T1-mxr2b6jk: resolvePlace tries the id provider by provider (stops at the first match) before any full sweep
  return resolvePlace(ctx, id);
}
