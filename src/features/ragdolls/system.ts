import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { CONFIG } from '../../config';
import { G, RAPIER, groups } from '../../core/Physics';
import { Rng } from '../../core/rng';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import { EXT, lookAppearance, type Appearance } from '../../npc/appearance';
/** C02: Appearance.ext bit of a cape (the body streams it while it flies). */
const CAPE_BIT = 1 << EXT.cape;
import { CLIP, clipId, evalClip, fkPose, Pose } from '../../npc/clips';
import { BONE, PIVOTS } from '../../npc/rig';
import { acquireNpcSkin, releaseNpcSkin, type NpcSkin } from '../../npc/skin';
import { NEIGHBOURS, NP, P, TORSO_C } from './body';
import { blastSpeed, RAG_CFG } from './config';
import { RagdollRender } from './Render';
import { clipParticles, particlesFromBones, SKIN_ROW, skinBody, torsoFrameOf, torsoTable } from './Skin';
import { C_GROUND, C_PLANE, Solver } from './Solver';
import { VehicleSweep } from './sweep';
import type { IRagdolls, RagdollLaunch, RagdollOwner, RagdollPart, RagdollRayHit, RagdollReturn, RagdollSource, RagdollStats, Vec3Like } from './types';
import { frameFromParticles, partPoint, pointVsBody, segSphere, segVsBody } from './people';
import { len2, len3, fix } from '../../npc/nogc';
import { VOID_HOOK } from '../god-void/hook'; // T2 hook (T2-N16)

/** Body states. */
// ASK-T2-mxrcnaro (T2-N14 pocket planets): radial gravity + the sphere as the ground plane
const _pc = new Float32Array(3);
const _pp = new THREE.Vector3();
const _pu = new THREE.Vector3();
const _pRay = new RAPIER.Ray({ x: 0, y: 0, z: 0 }, { x: 0, y: -1, z: 0 });
const PLANET_RAY_GROUPS = groups(G.DEBRIS, G.WORLD);
/** pelvisGround on a planet: the lie frame (facing on the tangent plane, up); pfOn = the last call was on a planet. */
const _pf = new THREE.Vector3();
const _pfu = new THREE.Vector3();
const _pfx = new THREE.Vector3();
let pfOn = false;
type RadialWorld = { readonly active: boolean; surfaceUp(p: THREE.Vector3, out: THREE.Vector3): THREE.Vector3 };

const ACTIVE = 0; // simulated in a solver slot, live row
const FREEZING = 1; // settled: frozen row written, still showing the live row until the frozen texture uploads
const FROZEN = 2; // scenery: frozen row, no CPU
const BLEND = 3; // owner getting it back: kinematic blend to the lie pose (solver slot as storage, live row)
const GONE = 4;

const N3 = NP * 3;
const DT = 1 / 60;
const FLAIL_FRAMES = 24;
const FLAIL_DUR = 0.7;

interface Body {
  id: number;
  st: number;
  slot: number;
  /** Live row (ACTIVE / FREEZING / BLEND) or -1. */
  row: number;
  /** Frozen row (FREEZING / FROZEN) or -1. */
  frow: number;
  app: Appearance;
  s: number;
  soot: number;
  owner: RagdollOwner | null;
  source: RagdollSource;
  /** Anchor: FROZEN / FREEZING fixed; ACTIVE / BLEND the last rendered torso centroid. */
  ax: number;
  ay: number;
  az: number;
  /** FROZEN: particles relative to the anchor. BLEND: start (0..38) + target (39..77) absolute. */
  local: Float32Array;
  t: number;
  air: number;
  conscious: boolean;
  ph: number;
  slow: number;
  lie: number;
  freezeT: number;
  blendT: number;
  front: boolean;
  yaw: number;
  impT: number;
  screamed: boolean;
  launchY: number;
  topY: number;
  trailT: number;
  dist: number;
  seq: number;
  fade: number;
  fading: boolean;
  /** Frames left to keep drawing after the owner took it back (no one-frame gap). */
  linger: number;
  groundStep: number;
  carrier: number;
  /** Last fixed step this body was stepped in. */
  stamp: number;
  /** Get up as soon as it settles (standUp). */
  wantUp: boolean;
  /** Steps until the next domino check. */
  dominoT: number;
  /** Flight tracking for the air record: take-off point (x, z) and seconds airborne. */
  fx0: number;
  fz0: number;
  flight: number;
  /** X06 freeze: seconds of ice left (game time), 0 = none. Iced ACTIVE bodies are not stepped (pose held mid-air). */
  ice: number;
  /** The frosted look while iced (made once per body). */
  iceApp: Appearance | null;
  /** T2 hook (T2-N13-b): the tint iceApp was made with. */
  iceHex?: number;
  /** Iced while simulated (a statue / mid-air): when the thaw finds it FROZEN, it wakes and crumples. */
  iceStand: boolean;
  /** C02 cape: last drawn anchor (LOCAL) and the smoothed lift 0..1 from its speed (only bodies wearing one). */
  capeX: number;
  capeY: number;
  capeZ: number;
  cape: number;
}

const ICE_TINT = 0xcfeaff;
/** Packed sRGB colour mixed k toward the ice tint. */
function frost(c: number, k: number, tint = ICE_TINT): number {
  const r = (c >> 16) & 255, g = (c >> 8) & 255, b = c & 255;
  const ir = (tint >> 16) & 255, ig = (tint >> 8) & 255, ib = tint & 255;
  return (Math.round(r + (ir - r) * k) << 16) | (Math.round(g + (ig - g) * k) << 8) | Math.round(b + (ib - b) * k);
}

const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _pose = new Pose();
const _rot = { x: 0, y: 0, z: 0, w: 1 };
const _pos = { x: 0, y: 0, z: 0 };
const _vel = { x: 0, y: 0, z: 0 };
const _imp = { x: 0, y: 0, z: 0 };
const _pt = { x: 0, y: 0, z: 0 };
const _c0 = new Float32Array(3);
const _c1 = new Float32Array(3);
const _R = new Float32Array(9);
const _C = new Float32Array(3);
const _X = new Float32Array(N3);
const _skin = new Float32Array(SKIN_ROW);
// X04 queries (own scratch: they run from other systems' steps)
const _PX = new Float32Array(N3);
const _qc = new Float32Array(3);
const _surf = { point: new THREE.Vector3(), normal: new THREE.Vector3() };
const sstep = (x: number) => (x <= 0 ? 0 : x >= 1 ? 1 : x * x * (3 - 2 * x));

/**
 * C03 · the ragdoll system (feature 'ragdolls' = ctx.ragdolls): pooled 13-particle verlet bodies drawn through the
 * pedestrian instanced meshes. Launch → simulate (ground plane from world heights, Rapier ball sweep against walls /
 * cars / planes / props, flail while conscious) → settle into a frozen row (scenery, no CPU) → wake on a blast or a
 * car → the owner (NPC, `char` actor, player) gets it back with a blend into the lie pose and plays its get-up clip.
 */
export class RagdollSystem implements FeatureSystem, IRagdolls {
  readonly name = 'ragdolls';
  private skin: NpcSkin | null = null;
  private solver: Solver | null = null;
  private render: RagdollRender | null = null;
  private sweep: VehicleSweep;
  private bodies: Body[] = [];
  private byId = new Map<number, Body>();
  private slotBody: (Body | null)[] = [];
  private seq = 0;
  private stepNo = 0;
  private flail: Float32Array | null = null;
  private lieB = new Float32Array(N3);
  private lieF = new Float32Array(N3);
  private offs: (() => void)[] = [];
  private emaMs = 0;
  private casts = 0;
  private shakeT = 0;
  private toastT = 0;
  private waking: Body | null = null;
  private ball: RAPIER_T.Ball | null = null;
  private queryGroups = groups(G.DEBRIS, G.WORLD | G.PARKED | G.PLAYER | G.PLANE | G.PROP);
  private camPos = new THREE.Vector3();
  /** Rapier getter targets (linvel / angvel / translation(target) write here: no allocation). */
  private rbT = { x: 0, y: 0, z: 0 };
  private rbL = { x: 0, y: 0, z: 0 };
  private rbA = { x: 0, y: 0, z: 0 };
  private frustum = new THREE.Frustum();
  private proj = new THREE.Matrix4();
  private sphere = new THREE.Sphere();
  private heroD = new Float32Array(32);
  private rng = Rng.from(CONFIG.game.seed, 0x43303352);
  readonly stats: RagdollStats = { active: 0, frozen: 0, launched: 0, styles: 0, solverMs: 0, cap: 0, casts: 0, drawCalls: 0, record: 0, iced: 0 };
  /** Glass sound throttle for shattering statues (real s). */
  private iceSndT = 0;
  private dmgT = 0;
  private recordT = 0;

  /** Rapier filter: everything but the ground / roads (the ground plane handles those) and people. */
  private readonly notGround = (c: RAPIER_T.Collider): boolean => {
    const t = this.ctx.physics.tagOf(c.handle);
    return !t || (t.kind !== 'ground' && t.kind !== 'road' && t.kind !== 'water' && t.kind !== 'npc');
  };

  constructor(private ctx: GameContext) {
    this.sweep = new VehicleSweep(ctx);
  }

  // ───────────────────────────── lifecycle ─────────────────────────────
  init(): void {
    const mobile = this.ctx.quality.isMobile;
    this.skin = acquireNpcSkin(mobile);
    const live = this.skin.live;
    // Z05: the live cap comes from ctx.physicsBudget.ragdolls (quality × capScale: G09 Heavy Metal raises it), so
    // the solver takes every live row we can draw (24 kept for the C01 pool); cap() clamps to the budget per step
    const cap = Math.max(8, live.liveRows - 24);
    this.solver = new Solver(cap);
    this.slotBody = new Array(cap).fill(null);
    const far = Math.min(4096, cap + live.frozenRows);
    this.render = new RagdollRender(this.skin, [RAG_CFG.heroCap, Math.min(256, far), far]);
    this.ctx.engine.scene.add(this.render.root);
    this.applyQuality();
    this.flail = torsoTable(CLIP.flail, FLAIL_DUR, FLAIL_FRAMES);
    clipParticles(CLIP.lieBack, 0, this.lieB, 0);
    clipParticles(CLIP.lieFront, 0, this.lieF, 0);
    this.ball = new RAPIER.Ball(RAG_CFG.sweepRadius);
    const ev = this.ctx.events;
    this.offs.push(
      ev.on('explosion', (e) => this.onBlast(e.position, e.radius, e.force)),
      ev.on('planeExplosion', (e) => !e.replay && this.onBlast(e.position, e.radius, e.kind === 'secondary' ? 1 : 1.5)),
      ev.on('carReset', (e) => void (e.keepScene || this.clear())),
      ev.on('physicsBudget.cleanup', (e) => this.onCleanup(e.owner)),
      ev.on('originShift', (e) => this.onOriginShift(e.delta.x, e.delta.z)),
      ev.on('qualityChanged', () => this.applyQuality()),
      ev.on('stateChanged', (e) => {
        if (e.to === 'menu' || e.to === 'title') this.clear();
      }),
    );
  }

  private applyQuality(): void {
    this.render?.setShadows(!!this.ctx.quality.current.shadows && CONFIG.npc.castShadows);
  }

  /** Active cap now: Z05's `physicsBudget.ragdolls` (quality × capScale), else RAG_CFG.max; ≤ the solver size. */
  private cap(): number {
    const pb = this.ctx.physicsBudget;
    const lv = this.ctx.quality.level as 'low' | 'medium' | 'high';
    const want = pb ? pb.ragdolls : (RAG_CFG.max[lv] ?? RAG_CFG.max.medium);
    return Math.min(this.solver?.cap ?? 0, want);
  }
  /** Frozen (lying scenery) cap: RAG_CFG.frozen per level × Z05 capScale, ≤ the frozen texture rows. */
  private frozenCap(): number {
    const lv = this.ctx.quality.level as 'low' | 'medium' | 'high';
    const scale = Math.max(0.25, CONFIG.physics.budget?.capScale ?? 1);
    return Math.min(this.skin?.live.frozenRows ?? 0, Math.round((RAG_CFG.frozen[lv] ?? RAG_CFG.frozen.medium) * scale));
  }

  /** Z05 'physicsBudget.cleanup' (god menu "Clean up world", `cleanup`): lying scenery bodies go, owned ones get up. */
  private onCleanup(owner: string | null): void {
    if (owner && owner !== 'ragdolls') return;
    for (let k = this.bodies.length - 1; k >= 0; k--) {
      const b = this.bodies[k];
      if (!b || b.st === GONE || b.st === ACTIVE || b.st === BLEND || b.ice > 0) continue;
      if (b.owner?.onReturn) b.lie = 0;
      else this.drop(b);
    }
  }

  dispose(): void {
    for (const off of this.offs) off();
    this.offs.length = 0;
    for (const b of [...this.bodies]) this.drop(b);
    this.render?.dispose();
    this.render = null;
    this.solver = null;
    if (this.skin) releaseNpcSkin();
    this.skin = null;
    if (this.ctx.ragdolls === this) this.ctx.ragdolls = undefined;
  }

  // ───────────────────────────── public API ─────────────────────────────
  launch(o: RagdollLaunch): number {
    const S = this.solver, skin = this.skin;
    if (!S || !skin || !RAG_CFG.enabled) return -1;
    const slot = this.allocSlot();
    if (slot < 0) return -1;
    const row = skin.live.acquire(false);
    if (row < 0) {
      S.free(slot);
      return -1;
    }
    const app = !o.look || typeof o.look === 'string' ? lookAppearance(o.look ?? 'random', Rng.from(CONFIG.game.seed, 0x43303353, o.seed ?? this.seq + 1)) : o.look;
    const s = o.scale ?? app.scale ?? 1;
    S.scale[slot] = s;
    // starting pose → particles
    const f = o.from;
    if (f.matrix) _m.copy(f.matrix);
    else _m.makeRotationY(f.yaw ?? 0).setPosition(f.x ?? 0, f.y ?? 0, f.z ?? 0);
    let bones = f.bones;
    if (!bones) {
      const cid = typeof f.clip === 'number' ? f.clip : f.clip ? clipId(f.clip) : CLIP.idle;
      bones = fkPose(evalClip(cid >= 0 ? cid : CLIP.idle, f.t ?? 0, _pose));
    }
    const base = slot * N3;
    particlesFromBones(bones, _m, s, S.p, base);
    // velocity (capped), spin about the centroid, the struck limb leads
    let vx = o.velocity.x, vy = o.velocity.y, vz = o.velocity.z;
    const capV = o.source === 'car' || o.source === 'domino' ? RAG_CFG.capCar : RAG_CFG.capBlast;
    const sp = len3(vx, vy, vz);
    if (sp > capV) {
      const k = capV / sp;
      vx *= k;
      vy *= k;
      vz *= k;
    }
    S.centroid(slot, _c0);
    let lead = -1;
    if (o.hit) {
      let best = Infinity;
      for (let i = 0; i < NP; i++) {
        const d = (S.p[base + i * 3] - o.hit.point.x) ** 2 + (S.p[base + i * 3 + 1] - o.hit.point.y) ** 2 + (S.p[base + i * 3 + 2] - o.hit.point.z) ** 2;
        if (d < best) {
          best = d;
          lead = i;
        }
      }
    }
    const wx = o.spin?.x ?? 0, wy = o.spin?.y ?? 0, wz = o.spin?.z ?? 0;
    for (let i = 0; i < NP; i++) {
      const q = base + i * 3;
      const rx = S.p[q] - _c0[0], ry = S.p[q + 1] - _c0[1], rz = S.p[q + 2] - _c0[2];
      let k = 1;
      if (lead >= 0) k = i === lead ? 1.6 : NEIGHBOURS[lead].includes(i) ? 1.3 : 1;
      const ux = vx * k + wy * rz - wz * ry;
      const uy = vy * k + wz * rx - wx * rz;
      const uz = vz * k + wx * ry - wy * rx;
      S.o[q] = S.p[q] - ux * DT;
      S.o[q + 1] = S.p[q + 1] - uy * DT;
      S.o[q + 2] = S.p[q + 2] - uz * DT;
      S.r[q] = S.p[q];
      S.r[q + 1] = S.p[q + 1];
      S.r[q + 2] = S.p[q + 2];
    }
    const b: Body = {
      id: ++this.seq,
      st: ACTIVE,
      slot,
      row,
      frow: -1,
      app,
      s,
      soot: o.soot ?? 0,
      owner: o.owner ?? null,
      source: o.source ?? 'other',
      ax: _c0[0],
      ay: _c0[1],
      az: _c0[2],
      local: new Float32Array(N3 * 2),
      t: 0,
      air: 0,
      conscious: o.conscious !== false,
      ph: this.rng.next(),
      slow: 0,
      lie: Infinity,
      freezeT: 0,
      blendT: 0,
      front: false,
      yaw: 0,
      impT: 0,
      screamed: false,
      launchY: _c0[1],
      topY: _c0[1],
      trailT: 0,
      dist: 0,
      seq: this.seq,
      fade: 1,
      fading: false,
      linger: 0,
      groundStep: 0,
      carrier: -1,
      stamp: 0,
      wantUp: false,
      dominoT: 0,
      fx0: _c0[0],
      fz0: _c0[2],
      flight: 0,
      ice: 0,
      iceApp: null,
      iceStand: false,
      capeX: _c0[0],
      capeY: _c0[1],
      capeZ: _c0[2],
      cape: 0.6,
    };
    this.add(b);
    this.slotBody[slot] = b;
    this.refreshGround(b, _c0[0], _c0[1], _c0[2]);
    this.stats.launched++;
    _v.set(_c0[0], _c0[1], _c0[2]);
    this.ctx.events.emit('ragdollLaunched', { position: _v, speed: len3(vx, vy, vz), source: b.source });
    return b.id;
  }

  impulseAt(center: Vec3Like, radius: number, strength: number, upBias = 0.45): number {
    const S = this.solver;
    if (!S || radius <= 0) return 0;
    let n = 0;
    for (let k = this.bodies.length - 1; k >= 0; k--) {
      const b = this.bodies[k];
      if (b.st === GONE || b.st === BLEND || b.linger > 0) continue;
      let cx: number, cy: number, cz: number;
      if (b.st === ACTIVE) {
        S.centroid(b.slot, _c0);
        cx = _c0[0];
        cy = _c0[1];
        cz = _c0[2];
      } else {
        cx = b.ax;
        cy = b.ay;
        cz = b.az;
      }
      let dx = cx - center.x, dy = cy - center.y, dz = cz - center.z;
      const d = len3(dx, dy, dz);
      if (d > radius) continue;
      if (d < 0.3) {
        dx = this.rng.range(-1, 1);
        dy = 0.5;
        dz = this.rng.range(-1, 1);
      }
      const l = len3(dx, dy, dz) || 1;
      const f = Math.pow(1 - d / radius, 0.7);
      const sp = strength * f + 1.5;
      const vx = (dx / l) * sp, vy = Math.max(0, dy / l) * sp + sp * upBias, vz = (dz / l) * sp;
      const spin = 2 + sp * 0.25;
      if (b.st === ACTIVE) this.kick(b, vx, vy, vz, spin);
      else if (!this.wake(b, vx, vy, vz, spin)) continue;
      b.conscious = !!b.owner;
      b.screamed = false;
      b.launchY = cy;
      b.topY = cy;
      n++;
    }
    return n;
  }

  /** F02: a shock front sweeping [inner, outer] m (horizontal) from a LOCAL centre throws every body in that annulus at dv m/s. */
  ringImpulse(center: Vec3Like, inner: number, outer: number, dv: number, upBias = 0.35): number {
    const S = this.solver;
    if (!S || !(outer > inner) || !(dv > 0.3)) return 0;
    let n = 0;
    const i2 = inner * inner, o2 = outer * outer;
    for (let k = this.bodies.length - 1; k >= 0; k--) {
      const b = this.bodies[k];
      if (b.st === GONE || b.st === BLEND || b.linger > 0) continue;
      if (b.st === ACTIVE) S.centroid(b.slot, _c0);
      else {
        _c0[0] = b.ax;
        _c0[1] = b.ay;
        _c0[2] = b.az;
      }
      const dx = _c0[0] - center.x, dz = _c0[2] - center.z;
      const d2 = dx * dx + dz * dz;
      if (d2 <= i2 || d2 > o2) continue;
      const d = Math.sqrt(d2) || 1;
      const sp = dv + 1;
      const vx = (dx / d) * sp, vy = sp * upBias + 1, vz = (dz / d) * sp;
      const spin = 2 + sp * 0.25;
      if (b.st === ACTIVE) this.kick(b, vx, vy, vz, spin);
      else if (!this.wake(b, vx, vy, vz, spin)) continue;
      b.conscious = !!b.owner;
      b.screamed = false;
      b.launchY = _c0[1];
      b.topY = _c0[1];
      n++;
    }
    return n;
  }

  swirl(c: Vec3Like, radius: number, shell: number, swirl: number, dv: number): number {
    const S = this.solver;
    if (!S || radius <= 0 || dv <= 0) return 0;
    let n = 0;
    for (let k = this.bodies.length - 1; k >= 0; k--) {
      const b = this.bodies[k];
      if (b.st === GONE || b.st === BLEND || b.linger > 0) continue;
      let vx = 0, vy = 0, vz = 0;
      if (b.st === ACTIVE) {
        S.centroid(b.slot, _c0);
        const q = b.slot * N3;
        vx = (S.p[q] - S.o[q]) / DT;
        vy = (S.p[q + 1] - S.o[q + 1]) / DT;
        vz = (S.p[q + 2] - S.o[q + 2]) / DT;
      } else {
        _c0[0] = b.ax;
        _c0[1] = b.ay;
        _c0[2] = b.az;
      }
      const rx = _c0[0] - c.x, ry = _c0[1] - c.y, rz = _c0[2] - c.z;
      const d = len3(rx, ry, rz);
      if (d > radius || d < 0.5) continue;
      // round the vertical axis through c, toward the shell (inward > 0), a little lift against gravity
      const hl = len2(rx, rz) || 1;
      const tx = -rz / hl, tz = rx / hl;
      const inward = Math.max(-15, Math.min(35, (d - shell) * 0.9));
      let ex = tx * swirl - (rx / d) * inward - vx;
      let ey = -(ry / d) * inward + 2 - vy;
      let ez = tz * swirl - (rz / d) * inward - vz;
      const el = len3(ex, ey, ez);
      if (el > dv) {
        ex *= dv / el;
        ey *= dv / el;
        ez *= dv / el;
      }
      if (b.st === ACTIVE) this.kick(b, ex, ey, ez, 1.5);
      else if (!this.wake(b, ex, ey + 4, ez, 2)) continue;
      b.conscious = !!b.owner;
      n++;
    }
    return n;
  }

  // T4 hook (F07): tornado vortex (IRagdolls.vortex): the field decides each body's velocity change.
  private readonly vtxOut = new THREE.Vector3();
  vortex(cx: number, cz: number, radius: number, field: (x: number, y: number, z: number, vx: number, vy: number, vz: number, out: THREE.Vector3) => boolean): number {
    const S = this.solver;
    if (!S || !(radius > 0)) return 0;
    let n = 0;
    for (let k = this.bodies.length - 1; k >= 0; k--) {
      const b = this.bodies[k];
      if (b.st === GONE || b.st === BLEND || b.linger > 0) continue;
      let vx = 0, vy = 0, vz = 0;
      if (b.st === ACTIVE) {
        S.centroid(b.slot, _c0);
        const q = b.slot * N3;
        vx = (S.p[q] - S.o[q]) / DT;
        vy = (S.p[q + 1] - S.o[q + 1]) / DT;
        vz = (S.p[q + 2] - S.o[q + 2]) / DT;
      } else {
        _c0[0] = b.ax;
        _c0[1] = b.ay;
        _c0[2] = b.az;
      }
      const dx = _c0[0] - cx, dz = _c0[2] - cz;
      if (dx * dx + dz * dz > radius * radius || !field(_c0[0], _c0[1], _c0[2], vx, vy, vz, this.vtxOut)) continue;
      const o = this.vtxOut;
      if (b.st === ACTIVE) this.kick(b, o.x, o.y, o.z, 1.5);
      else if (!this.wake(b, o.x, o.y + 4, o.z, 2)) continue;
      b.conscious = !!b.owner;
      n++;
    }
    return n;
  }

  throwAt(center: Vec3Like, radius: number, vx: number, vy: number, vz: number): number {
    const S = this.solver;
    if (!S || radius <= 0) return 0;
    let n = 0;
    for (let k = this.bodies.length - 1; k >= 0; k--) {
      const b = this.bodies[k];
      if (b.st === GONE || b.st === BLEND || b.linger > 0) continue;
      if (b.st === ACTIVE) {
        S.centroid(b.slot, _c0);
      } else {
        _c0[0] = b.ax;
        _c0[1] = b.ay;
        _c0[2] = b.az;
      }
      const dx = _c0[0] - center.x, dy = _c0[1] - center.y, dz = _c0[2] - center.z;
      const d = len3(dx, dy, dz);
      if (d > radius) continue;
      const f = 1 - (0.5 * d) / radius;
      const l = d || 1;
      const ux = (dx / l) * 3, uz = (dz / l) * 3;
      const spin = 3 + len2(vx, vz) * 0.1;
      if (b.st === ACTIVE) this.kick(b, vx * f + ux, vy * f, vz * f + uz, spin);
      else if (!this.wake(b, vx * f + ux, vy * f, vz * f + uz, spin)) continue;
      b.conscious = !!b.owner;
      n++;
    }
    return n;
  }

  /** H02 Nova Beam: bodies within r of the LOCAL segment s + d·t (d unit, t ∈ [0, len]) fly along d at `speed` (+ lift). */
  alongSegment(s: Vec3Like, d: Vec3Like, len: number, r: number, speed: number): number {
    const S = this.solver;
    if (!S || !(r > 0) || !(len > 0)) return 0;
    let n = 0;
    const r2 = r * r;
    for (let k = this.bodies.length - 1; k >= 0; k--) {
      const b = this.bodies[k];
      if (b.st === GONE || b.st === BLEND || b.linger > 0) continue;
      if (b.st === ACTIVE) S.centroid(b.slot, _c0);
      else {
        _c0[0] = b.ax;
        _c0[1] = b.ay;
        _c0[2] = b.az;
      }
      const t = Math.max(0, Math.min(len, (_c0[0] - s.x) * d.x + (_c0[1] - s.y) * d.y + (_c0[2] - s.z) * d.z));
      const fx = s.x + d.x * t - _c0[0], fy = s.y + d.y * t - _c0[1], fz = s.z + d.z * t - _c0[2];
      if (fx * fx + fy * fy + fz * fz > r2) continue;
      const vx = d.x * speed, vy = d.y * speed + speed * 0.2 + 1.5, vz = d.z * speed;
      const spin = 3 + speed * 0.12;
      if (b.st === ACTIVE) this.kick(b, vx, vy, vz, spin);
      else if (!this.wake(b, vx, vy, vz, spin)) continue;
      b.conscious = !!b.owner;
      b.screamed = false;
      b.launchY = _c0[1];
      b.topY = _c0[1];
      n++;
    }
    return n;
  }

  // ───────────────────────────── X06 freeze: ice ─────────────────────────────
  /** T2 hook (T2-N13-b): packed sRGB tint of petrify statues (ice held >= 1e5 s), -1 = the ice look. */
  petrifyTint = -1;

  freezeWithin(center: Vec3Like, radius: number, seconds: number): number {
    if (!this.solver || !(radius > 0) || !(seconds > 0)) return 0;
    let n = 0;
    for (const b of this.bodies) {
      if (b.st === GONE || b.st === BLEND || b.linger > 0 || b.fading) continue;
      this.centreOf(b);
      if (len3(_qc[0] - center.x, _qc[1] - center.y, _qc[2] - center.z) > radius) continue;
      if (this.applyIce(b, seconds)) n++;
    }
    return n;
  }

  // T7 hook (X08): the size ray resizes a flying / lying body: particles scaled about the centroid, solver + skin scale.
  rescale(id: number, scale: number): boolean {
    const b = this.byId.get(id);
    const S = this.solver;
    if (!b || !S || b.st !== ACTIVE || !(scale > 0)) return false;
    const old = S.scale[b.slot];
    if (!(old > 0)) return false;
    const k = scale / old;
    S.centroid(b.slot, _c0);
    const base = b.slot * N3;
    for (let i = 0; i < N3; i++) {
      const c = _c0[i % 3];
      S.p[base + i] = c + (S.p[base + i] - c) * k;
      S.o[base + i] = c + (S.o[base + i] - c) * k;
    }
    S.scale[b.slot] = scale;
    b.s = scale;
    return true;
  }

  iceBody(id: number, seconds: number): boolean {
    const b = this.byId.get(id);
    if (!b || b.st === GONE || b.st === BLEND || b.linger > 0 || !(seconds > 0)) return false;
    return this.applyIce(b, seconds);
  }

  thawWithin(center: Vec3Like, radius: number, shatter = false): number {
    let n = 0;
    for (let k = this.bodies.length - 1; k >= 0; k--) {
      const b = this.bodies[k];
      if (!b || !(b.ice > 0) || b.st === GONE) continue;
      this.centreOf(b);
      const dx = _qc[0] - center.x, dy = _qc[1] - center.y, dz = _qc[2] - center.z;
      const d = len3(dx, dy, dz);
      if (d > radius) continue;
      n++;
      if (!shatter) {
        this.thawBody(b);
        continue;
      }
      // the pop: outward from the hit, a little up (fast enough to break the ice)
      const l = d > 0.2 ? d : 1;
      const sp = RAG_CFG.iceShatter + 2;
      const vx = d > 0.2 ? (dx / l) * sp : this.rng.range(-3, 3), vz = d > 0.2 ? (dz / l) * sp : this.rng.range(-3, 3);
      if (b.st === ACTIVE) this.kick(b, vx, 3, vz, 2.5);
      else if (b.st === FROZEN || b.st === FREEZING) {
        if (!this.wake(b, vx, 3, vz, 2.5)) this.thawBody(b);
      } else this.thawBody(b);
    }
    return n;
  }

  /** Turn a body to ice: a simulated one stops dead (verlet at rest, interpolation pinned), a lying one keeps lying. */
  private applyIce(b: Body, seconds: number): boolean {
    const S = this.solver;
    if (!S) return false;
    if (b.st === ACTIVE && b.slot >= 0) {
      const base = b.slot * N3;
      for (let i = 0; i < N3; i++) S.o[base + i] = S.r[base + i] = S.p[base + i];
      b.iceStand = true;
    } else if (b.st !== FROZEN && b.st !== FREEZING) return false;
    const fresh = !(b.ice > 0);
    b.ice = Math.max(b.ice, seconds);
    // T2 hook (T2-N13-b): petrify (seconds >= 1e5 = a statue for the session) tints in petrifyTint, not ice
    const tint = seconds >= 1e5 && this.petrifyTint >= 0 ? this.petrifyTint : ICE_TINT;
    if (!b.iceApp || (b.iceHex ?? ICE_TINT) !== tint) {
      const a = b.app, k = tint === ICE_TINT ? RAG_CFG.iceTint : 0.86;
      b.iceHex = tint;
      b.iceApp = { ...a, skin: frost(a.skin, k * 0.85, tint), top: frost(a.top, k, tint), bottom: frost(a.bottom, k, tint), shoes: frost(a.shoes, k, tint), hair: frost(a.hair, k * 1.15 > 1 ? 1 : k * 1.15, tint), acc: frost(a.acc, k, tint), inner: frost(a.inner, k, tint) };
    }
    if (fresh) {
      this.centreOf(b);
      _v.set(_qc[0], _qc[1], _qc[2]);
      this.ctx.fx.dust(_v, 0.9 * b.s, 0xeaf6ff);
    }
    return true;
  }

  /** The ice breaks: shards, ice chips, a tinkle (throttled). The caller pushes the body. */
  private shatterIce(b: Body): void {
    b.ice = 0;
    this.centreOf(b);
    _v.set(_qc[0], _qc[1], _qc[2]);
    this.ctx.fx.glassShards(_v, 18);
    this.ctx.fx.dust(_v, 1.3 * b.s, 0xeaf6ff);
    try {
      this.ctx.damage?.debris.burst(_v, { count: 4, size: 0.18 * b.s, look: 'ice', color: 0xd8f2ff, speed: 7 });
    } catch {
      /* D01 optional */
    }
    if (this.iceSndT <= 0) {
      this.iceSndT = 0.07;
      this.ctx.events.emit('glassBreak', { position: _v, shattered: true });
    }
  }

  /** Time is up (or a quiet thaw): a statue left as scenery wakes and crumples; a flying one simply falls from rest. */
  private thawBody(b: Body): void {
    b.ice = 0;
    if ((b.st === FROZEN || b.st === FREEZING) && b.iceStand) this.wake(b, 0, -0.2, 0, 0.4);
    b.iceStand = false;
  }

  release(id: number): void {
    const b = this.byId.get(id);
    if (b) this.drop(b);
  }

  disown(id: number): void {
    const b = this.byId.get(id);
    if (!b) return;
    b.owner = null;
    b.lie = Infinity;
  }

  clear(): void {
    for (const b of [...this.bodies]) {
      const ow = b.owner;
      if (ow?.onReturn && b.st !== GONE) {
        this.pelvisGround(b, _v);
        try {
          ow.onReturn({ x: _v.x, y: _v.y, z: _v.z, yaw: b.yaw, front: false, soot: b.soot, standing: true });
        } catch {
          /* owner gone */
        }
      }
      this.drop(b);
    }
  }

  standUp(id: number): void {
    const b = this.byId.get(id);
    if (!b || b.st === GONE || b.st === BLEND) return;
    b.wantUp = true;
    if (b.st === FROZEN || b.st === FREEZING) b.lie = 0;
    else if (b.st === ACTIVE && this.solver && this.solver.maxSpeed(b.slot, DT) < 2.5 && b.air === 0) this.freeze(b, false);
  }

  // T7 hook (X07): the gravity gun holds a body by its pelvis (limbs dangle) and throws it
  pin(id: number, tx: number, ty: number, tz: number, rate: number, maxV = 45): boolean {
    const b = this.byId.get(id);
    const S = this.solver;
    if (!b || !S || b.st === GONE || b.st === BLEND) return false;
    if (b.st !== ACTIVE && !this.wake(b, 0, 1, 0, 0.5)) return false;
    const base = b.slot * N3;
    const px = (S.p[base] + S.p[base + 3]) * 0.5, py = (S.p[base + 1] + S.p[base + 4]) * 0.5, pz = (S.p[base + 2] + S.p[base + 5]) * 0.5;
    let ux = (tx - px) * rate, uy = (ty - py) * rate, uz = (tz - pz) * rate;
    const sp = len3(ux, uy, uz);
    if (sp > maxV) (ux *= maxV / sp), (uy *= maxV / sp), (uz *= maxV / sp);
    for (let q = base; q < base + 6; q += 3) {
      S.o[q] = S.p[q] - ux * DT;
      S.o[q + 1] = S.p[q + 1] - uy * DT;
      S.o[q + 2] = S.p[q + 2] - uz * DT;
    }
    b.slow = 0;
    b.t = Math.min(b.t, 1);
    b.air = Math.max(b.air, 0.01);
    return true;
  }

  // T7 hook (X07): a held body leaves at this velocity (m/s, LOCAL), tumbling
  fling(id: number, vx: number, vy: number, vz: number, spin = 4): boolean {
    const b = this.byId.get(id);
    if (!b || !this.solver || b.st !== ACTIVE) return false;
    this.kick(b, vx, vy, vz, spin);
    b.screamed = false;
    return true;
  }

  // T2 hook (T2-N07-b): wormhole gates. visit(prev pelvis, pelvis, out) → true = carry the body: particles × out.m (rigid,
  // LOCAL: the verlet velocity turns with it), then + out.dv m/s. Lying bodies (a hole under them) wake first.
  portalPass(visit: (x0: number, y0: number, z0: number, x1: number, y1: number, z1: number, out: { m: THREE.Matrix4; dv: THREE.Vector3 }) => boolean, out: { m: THREE.Matrix4; dv: THREE.Vector3 }): number {
    const S = this.solver;
    if (!S) return 0;
    let n = 0;
    for (let k = this.bodies.length - 1; k >= 0; k--) {
      const b = this.bodies[k];
      if (b.st === GONE || b.st === BLEND || b.linger > 0 || b.ice > 0 || b.fading) continue;
      const act = b.st === ACTIVE, q = b.slot * N3, L = b.local;
      const x1 = act ? (S.p[q] + S.p[q + 3]) * 0.5 : b.ax + (L[0] + L[3]) * 0.5, y1 = act ? (S.p[q + 1] + S.p[q + 4]) * 0.5 : b.ay + (L[1] + L[4]) * 0.5, z1 = act ? (S.p[q + 2] + S.p[q + 5]) * 0.5 : b.az + (L[2] + L[5]) * 0.5;
      const x0 = act ? (S.o[q] + S.o[q + 3]) * 0.5 : x1, y0 = act ? (S.o[q + 1] + S.o[q + 4]) * 0.5 : y1, z0 = act ? (S.o[q + 2] + S.o[q + 5]) * 0.5 : z1;
      if (!visit(x0, y0, z0, x1, y1, z1, out)) continue;
      if (!act && (!this.wake(b, 0, -1, 0, 0.5) || b.st !== ACTIVE)) continue;
      const e = out.m.elements, dv = out.dv, base = b.slot * N3;
      for (let s = 0; s < 3; s++) {
        const A = s === 0 ? S.p : s === 1 ? S.o : S.r;
        for (let i = base; i < base + N3; i += 3) {
          const px = A[i], py = A[i + 1], pz = A[i + 2];
          A[i] = e[0] * px + e[4] * py + e[8] * pz + e[12];
          A[i + 1] = e[1] * px + e[5] * py + e[9] * pz + e[13];
          A[i + 2] = e[2] * px + e[6] * py + e[10] * pz + e[14];
          if (s === 1) {
            A[i] -= dv.x * DT;
            A[i + 1] -= dv.y * DT;
            A[i + 2] -= dv.z * DT;
          }
        }
      }
      b.slow = 0;
      b.t = Math.min(b.t, 1);
      b.air = Math.max(b.air, 0.01);
      b.screamed = false;
      S.centroid(b.slot, _c0);
      b.launchY = _c0[1];
      b.topY = _c0[1];
      this.refreshGround(b, _c0[0], _c0[1], _c0[2]);
      n++;
    }
    return n;
  }

  // T2 hook (T2-N12): shrapnel cam candidates: [id, pelvis xyz, velocity xyz] per simulated body (verlet: p - o).
  flying(out: Float64Array, max: number): number {
    const S = this.solver;
    if (!S) return 0;
    let n = 0;
    for (let k = 0; k < this.bodies.length && n < max && (n + 1) * 7 <= out.length; k++) {
      const b = this.bodies[k];
      if (b.st !== ACTIVE || b.ice > 0 || b.fading) continue;
      const q = b.slot * N3, o = n * 7;
      out[o] = b.id;
      out[o + 1] = (S.p[q] + S.p[q + 3]) * 0.5;
      out[o + 2] = (S.p[q + 1] + S.p[q + 4]) * 0.5;
      out[o + 3] = (S.p[q + 2] + S.p[q + 5]) * 0.5;
      out[o + 4] = (S.p[q] + S.p[q + 3] - S.o[q] - S.o[q + 3]) * 0.5 / DT;
      out[o + 5] = (S.p[q + 1] + S.p[q + 4] - S.o[q + 1] - S.o[q + 4]) * 0.5 / DT;
      out[o + 6] = (S.p[q + 2] + S.p[q + 5] - S.o[q + 2] - S.o[q + 5]) * 0.5 / DT;
      n++;
    }
    return n;
  }

  alive(id: number): boolean {
    const b = this.byId.get(id);
    return !!b && b.st !== GONE;
  }

  pelvisOf(id: number, out: THREE.Vector3): THREE.Vector3 | null {
    const b = this.byId.get(id);
    if (!b || b.st === GONE) return null;
    if ((b.st === ACTIVE || b.st === BLEND) && this.solver) {
      const S = this.solver;
      const o = b.slot * N3;
      out.set((S.p[o] + S.p[o + 3]) * 0.5, (S.p[o + 1] + S.p[o + 4]) * 0.5, (S.p[o + 2] + S.p[o + 5]) * 0.5);
    } else {
      const L = b.local;
      out.set(b.ax + (L[0] + L[3]) * 0.5, b.ay + (L[1] + L[4]) * 0.5, b.az + (L[2] + L[5]) * 0.5);
    }
    return out;
  }

  // ───────────────────────────── X04: read-only queries ─────────────────────────────
  /** The pose of a body now → X (alpha: render interpolation of an active body; 1 = the solver's last step). */
  private particlesOf(b: Body, X: Float32Array, alpha: number): boolean {
    const S = this.solver;
    if ((b.st === ACTIVE || b.st === BLEND) && b.slot >= 0 && S) {
      const base = b.slot * N3;
      const a = b.st === BLEND || !(alpha < 1) ? 1 : Math.max(0, alpha);
      if (a >= 1) for (let i = 0; i < N3; i++) X[i] = S.p[base + i];
      else for (let i = 0; i < N3; i++) X[i] = S.r[base + i] + (S.p[base + i] - S.r[base + i]) * a;
      return true;
    }
    if (b.st === FROZEN || b.st === FREEZING) {
      const L = b.local;
      for (let i = 0; i < N3; i += 3) {
        X[i] = b.ax + L[i];
        X[i + 1] = b.ay + L[i + 1];
        X[i + 2] = b.az + L[i + 2];
      }
      return true;
    }
    return false;
  }

  /** Bounding centre of a body for the X04 tests → _qc (active: this step's torso centroid; else the anchor). */
  private centreOf(b: Body): void {
    const S = this.solver;
    if (b.st === ACTIVE && b.slot >= 0 && S) S.centroid(b.slot, _qc);
    else {
      _qc[0] = b.ax;
      _qc[1] = b.ay;
      _qc[2] = b.az;
    }
  }

  pointOf(id: number, part: RagdollPart, out: THREE.Vector3, alpha = 1): boolean {
    const b = this.byId.get(id);
    if (!b || b.st === GONE || !this.particlesOf(b, _PX, alpha)) return false;
    partPoint(_PX, 0, part, out);
    return true;
  }

  frameOf(id: number, out: THREE.Matrix4, alpha = 1): boolean {
    const b = this.byId.get(id);
    if (!b || b.st === GONE || !this.particlesOf(b, _PX, alpha)) return false;
    frameFromParticles(_PX, 0, b.s, out);
    return true;
  }

  rayHit(s: Vec3Like, d: Vec3Like, len: number, pad: number, out: RagdollRayHit): number {
    let best = -1;
    let bestT = len;
    for (let k = 0; k < this.bodies.length; k++) {
      const b = this.bodies[k];
      if (b.st === GONE || b.linger > 0) continue;
      this.centreOf(b);
      if (!segSphere(s.x, s.y, s.z, d.x, d.y, d.z, bestT, _qc[0], _qc[1], _qc[2], 1.3 * b.s + pad)) continue;
      if (!this.particlesOf(b, _PX, 1)) continue;
      const t = segVsBody(_PX, 0, b.s, s.x, s.y, s.z, d.x, d.y, d.z, bestT, pad, _surf);
      if (t < 0 || t > bestT) continue;
      bestT = t;
      best = b.id;
      out.point.copy(_surf.point);
      out.normal.copy(_surf.normal);
      out.distance = t;
      out.owner = b.owner;
    }
    out.id = best;
    return best;
  }

  nearest(x: number, y: number, z: number, tol: number, out: RagdollRayHit): number {
    let best = -1;
    let bestD = tol;
    for (let k = 0; k < this.bodies.length; k++) {
      const b = this.bodies[k];
      if (b.st === GONE || b.linger > 0) continue;
      this.centreOf(b);
      const dx = x - _qc[0], dy = y - _qc[1], dz = z - _qc[2];
      const r = 1.3 * b.s + tol;
      if (dx * dx + dy * dy + dz * dz > r * r) continue;
      if (!this.particlesOf(b, _PX, 1)) continue;
      const dd = pointVsBody(_PX, 0, b.s, x, y, z, _surf);
      if (dd > bestD) continue;
      bestD = dd;
      best = b.id;
      out.point.copy(_surf.point);
      out.normal.copy(_surf.normal);
      out.distance = dd;
      out.owner = b.owner;
    }
    out.id = best;
    return best;
  }

  movingNear(x: number, y: number, z: number, r: number, minSpeed: number): boolean {
    const S = this.solver;
    if (!S) return false;
    const r2 = r * r;
    const v = minSpeed * DT;
    const v2 = v * v;
    for (let k = 0; k < this.bodies.length; k++) {
      const b = this.bodies[k];
      if (b.st !== ACTIVE || b.slot < 0) continue;
      const q = b.slot * N3 + P.hipL * 3;
      const dx = S.p[q] - x, dy = S.p[q + 1] - y, dz = S.p[q + 2] - z;
      if (dx * dx + dz * dz > r2 || dy < -2.5 || dy > 2.5) continue;
      const mx = S.p[q] - S.o[q], my = S.p[q + 1] - S.o[q + 1], mz = S.p[q + 2] - S.o[q + 2];
      if (mx * mx + my * my + mz * mz >= v2) return true;
    }
    return false;
  }

  snapshot(out?: Float32Array): Float32Array {
    const S = this.solver;
    let n = 0;
    for (const b of this.bodies) if (b.st === ACTIVE) n++;
    const need = 1 + n * (1 + N3);
    const snap = out && out.length >= need ? out : new Float32Array(need);
    snap[0] = n;
    let o = 1;
    if (S) {
      for (const b of this.bodies) {
        if (b.st !== ACTIVE) continue;
        snap[o++] = b.id;
        snap.set(S.p.subarray(b.slot * N3, b.slot * N3 + N3), o);
        o += N3;
      }
    }
    return snap;
  }

  restore(snap: Float32Array): void {
    const S = this.solver;
    if (!S) return;
    const n = snap[0] | 0;
    let o = 1;
    for (let k = 0; k < n; k++) {
      const b = this.byId.get(snap[o]);
      o++;
      if (b && b.st === ACTIVE) {
        const base = b.slot * N3;
        for (let i = 0; i < N3; i++) {
          S.p[base + i] = snap[o + i];
          S.o[base + i] = snap[o + i];
          S.r[base + i] = snap[o + i];
        }
      }
      o += N3;
    }
  }

  // ───────────────────────────── body bookkeeping ─────────────────────────────
  private add(b: Body): void {
    this.bodies.push(b);
    this.byId.set(b.id, b);
  }

  /** Free everything a body holds (no callbacks). */
  private drop(b: Body): void {
    const live = this.skin?.live;
    if (b.slot >= 0 && this.solver) {
      this.solver.free(b.slot);
      this.slotBody[b.slot] = null;
    }
    b.slot = -1;
    if (live) {
      if (b.row >= 0 && !live.isFrozen(b.row)) live.release(b.row);
      if (b.frow >= 0) live.release(b.frow);
    }
    b.row = -1;
    b.frow = -1;
    b.st = GONE;
    this.byId.delete(b.id);
    const i = this.bodies.indexOf(b);
    if (i >= 0) {
      this.bodies[i] = this.bodies[this.bodies.length - 1];
      this.bodies.pop();
    }
  }

  /** Lost for good (fell out of the world, budget): tell the owner, then free. */
  private lose(b: Body): void {
    const ow = b.owner;
    b.owner = null;
    try {
      ow?.onLost?.();
    } catch {
      /* owner gone */
    }
    this.drop(b);
  }

  /** A solver slot, freezing the least interesting active body when over the cap. */
  private allocSlot(): number {
    const S = this.solver!;
    let active = 0;
    for (const b of this.bodies) if (b.st === ACTIVE || b.st === BLEND) active++;
    if (active >= this.cap()) {
      const victim = this.worstActive();
      if (!victim) return -1;
      this.freeze(victim, true);
    }
    return S.alloc();
  }

  /** The furthest / oldest / slowest active body. */
  private worstActive(): Body | null {
    const S = this.solver!;
    let best: Body | null = null;
    let bestK = -Infinity;
    for (const b of this.bodies) {
      if (b.st !== ACTIVE) continue;
      const k = b.t * 2 + b.dist * 0.05 + (S.maxSpeed(b.slot, DT) < 2 ? 20 : 0) - b.air * 5;
      if (k > bestK) {
        bestK = k;
        best = b;
      }
    }
    return best;
  }

  // ───────────────────────────── simulation ─────────────────────────────
  fixedUpdate(dt: number): void {
    const S = this.solver;
    if (!S || !this.skin) return;
    this.stepNo++;
    if (!this.bodies.length) {
      this.stats.solverMs = 0;
      return;
    }
    this.sweep.update();
    if (this.sweep.active) this.carVsFrozen();
    const t0 = performance.now();
    this.casts = 0;
    const iters = this.ctx.quality.isMobile ? RAG_CFG.itersPhone : RAG_CFG.itersDesktop;
    const g = CONFIG.physics.gravity;
    const stamp = this.stepNo;
    // T2 hook (G09): gravity zones scale a body's gravity (gravityAt = 1 outside every zone; skipped with no zone)
    const gz = this.ctx.physicsSliders;
    const zoned = !!gz && gz.zoneCount > 0;
    // T2 hook (T2-N11): world tilt: the y part of gravityDir scales g, its x / z part is pushed onto the particles
    const gd = CONFIG.physics.gravityDir;
    const tilt = !!gd && gd.y > -0.99999;
    const tgy = tilt ? -gd.y : 1, tax = tilt ? -g * gd.x * dt * dt : 0, taz = tilt ? -g * gd.z * dt * dt : 0;
    // ASK-T2-mxrcnaro: on a pocket planet every body falls along -surfaceUp at its centroid
    const pl = this.radial();
    for (let k = this.bodies.length - 1; k >= 0; k--) {
      const b = this.bodies[k];
      if (!b || b.stamp === stamp) continue; // (a drop may swap an already stepped body down)
      b.stamp = stamp;
      if (b.ice > 0) {
        b.ice -= dt;
        if (b.ice <= 0) this.thawBody(b);
        else if (b.st === ACTIVE) continue; // held in ice: not stepped
      }
      if (b.st === ACTIVE && pl) {
        S.centroid(b.slot, _pc);
        pl.surfaceUp(_pp.set(_pc[0], _pc[1], _pc[2]), _pu);
        const gp = zoned ? g * gz.gravityAt(_pc[0], _pc[1], _pc[2]) : g;
        this.stepBody(b, dt, gp * _pu.y, iters);
        const px = gp * _pu.x * dt * dt, pz = gp * _pu.z * dt * dt;
        if (b.st === ACTIVE) for (let q = b.slot * N3, e = q + N3; q < e; q += 3) (S.p[q] += px), (S.p[q + 2] += pz);
      } else if (b.st === ACTIVE) {
        this.stepBody(b, dt, (zoned ? g * gz.gravityAt(S.p[b.slot * N3], S.p[b.slot * N3 + 1], S.p[b.slot * N3 + 2]) : g) * tgy, iters);
        if (tilt && b.st === ACTIVE) for (let q = b.slot * N3, e = q + N3; q < e; q += 3) (S.p[q] += tax), (S.p[q + 2] += taz); // T2 hook (T2-N11)
      } else if (b.st === BLEND && b.linger === 0) this.stepBlend(b, dt);
    }
    // over the cap (quality dropped): freeze the least interesting
    let active = 0;
    for (const b of this.bodies) if (b.st === ACTIVE) active++;
    const cap = this.cap();
    while (active > cap) {
      const v = this.worstActive();
      if (!v) break;
      this.freeze(v, true);
      active--;
    }
    this.emaMs += (performance.now() - t0 - this.emaMs) * 0.08;
    this.stats.solverMs = fix(this.emaMs, 3);
    this.stats.casts = this.casts;
  }

  private stepBody(b: Body, dt: number, g: number, iters: number): void {
    const S = this.solver!;
    const s = b.slot;
    const C = RAG_CFG;
    b.t += dt;
    b.impT -= dt;
    // flail drive: conscious + airborne
    let drive: Float32Array | null = null;
    let off = 0;
    if (b.conscious && b.air > C.flailAfter && this.flail) {
      b.ph += dt * C.flailHz;
      const f = Math.floor((b.ph % 1) * FLAIL_FRAMES);
      drive = this.flail;
      off = f * N3;
    }
    S.integrate(s, dt, g, C.airDrag, drive, off, C.flailK);
    // sweep from the old to the new centroid (world colliders, cars, planes, props)
    S.centroid(s, _c0, S.r);
    S.centroid(s, _c1);
    const mvx = _c1[0] - _c0[0], mvy = _c1[1] - _c0[1], mvz = _c1[2] - _c0[2];
    const speed = Math.sqrt(mvx * mvx + mvy * mvy + mvz * mvz) / dt;
    if (S.cT[s] > 0) {
      S.cT[s]--;
      // a moving carrier (car roof, plane piece) carries its plane along
      S.cx[s] += S.cvx[s] * dt;
      S.cy[s] += S.cvy[s] * dt;
      S.cz[s] += S.cvz[s] * dt;
      if (S.cT[s] === 0) b.carrier = -1;
    }
    if (speed > C.sweepMin) this.castSweep(b, mvx, mvy, mvz);
    else if ((this.stepNo + s) % 6 === 0) this.projectSupport(b);
    // ground plane: every 2 steps, every step when fast
    if (++b.groundStep >= (speed > 15 ? 1 : 2)) {
      b.groundStep = 0;
      this.refreshGround(b, _c1[0], _c1[1], _c1[2]);
    }
    S.solve(s, iters, S.cT[s] > 0, 0.25);
    S.post(s, dt, C.restitution, C.bounceMin, C.carry);
    // carrier reaction (30 % of the impulse the body took)
    if (b.carrier >= 0 && (S.jx[s] !== 0 || S.jy[s] !== 0 || S.jz[s] !== 0)) {
      const rb = this.ctx.physics.world.bodies.get(b.carrier);
      if (rb && rb.isDynamic()) {
        const k = -C.reaction;
        _imp.x = S.jx[s] * k;
        _imp.y = S.jy[s] * k;
        _imp.z = S.jz[s] * k;
        _pt.x = S.cx[s];
        _pt.y = S.cy[s];
        _pt.z = S.cz[s];
        rb.applyImpulseAtPoint(_imp, _pt, true);
      }
    }
    // contacts → airborne time, impacts
    let touching = false;
    const cf = S.cf;
    for (let i = 0; i < NP; i++) if (cf[s * NP + i] !== 0) touching = true;
    if (touching) b.air = 0;
    else {
      b.air += dt;
      b.flight += dt;
    }
    const hv = S.hitV[s];
    if (hv > 3) this.impact(b, hv);
    // domino: a fast body bowls over the standing people it passes through (60 % of its velocity)
    if (speed > C.dominoSpeed && --b.dominoT <= 0) {
      b.dominoT = 3;
      const k = C.domino / dt;
      S.centroid(s, _c1);
      const n = this.ctx.npcs.ragdollHit?.(_c1[0], _c1[1], _c1[2], 0.95 * b.s, mvx * k, mvy * k, mvz * k) ?? 0;
      // the new bodies may have pushed this one out of the active cap (frozen, slot reused): stop here then
      if (b.st !== ACTIVE || this.slotBody[s] !== b) return;
      if (n > 0) this.kick(b, (-mvx * 0.25) / dt, 0, (-mvz * 0.25) / dt, 2); // it loses a quarter of its speed per person
    }
    // tracking for screams / trails / style
    S.centroid(s, _c1);
    if (_c1[1] > b.topY) b.topY = _c1[1];
    if (!b.screamed && b.conscious && b.air > 0.8 && speed > 12) {
      b.screamed = true;
      _v.set(_c1[0], _c1[1], _c1[2]);
      this.ctx.events.emit('ragdollScream', { position: _v, speed });
    }
    if (b.topY - b.launchY > C.trailApex && b.air > 0.2) {
      b.trailT -= dt;
      if (b.trailT <= 0) {
        b.trailT = 0.09;
        _v.set(_c1[0], _c1[1], _c1[2]);
        this.ctx.fx.dust(_v, 0.35, 0xd8cfc0);
      }
    }
    // out of the world
    if (_c1[1] < CONFIG.world.killY - 200) {
      this.lose(b);
      return;
    }
    // settle: everything slow for a while, or the time limit
    const vmax = S.maxSpeed(s, dt);
    if (vmax < C.settleSpeed && b.air === 0) b.slow += dt;
    else b.slow = 0;
    const limit = this.ctx.quality.isMobile ? C.maxSimPhone : C.maxSim;
    if (b.slow > C.settleTime || (b.t > limit && vmax < 6)) this.freeze(b, false);
    else if (b.t > limit * 2.5) this.freeze(b, true);
  }

  /** ASK-T2-mxrcnaro: the active pocket planet (radial gravity), else null. */
  private radial(): RadialWorld | null {
    const pl = (this.ctx.features as { planetoid?: RadialWorld }).planetoid;
    return pl && pl.active ? pl : null;
  }

  /**
   * ASK-T2-mxrcnaro: the planet's tangent plane under the body (one ray along -up): the ground plane while it can be
   * written as h(x, z) (up.y > 0.35), else the contact plane (the sides / underside of the sphere). Nothing within
   * 7 m: no ground (in flight / orbit).
   */
  private planetGround(b: Body, pl: RadialWorld, x: number, y: number, z: number): void {
    const S = this.solver!;
    const s = b.slot;
    const u = pl.surfaceUp(_pp.set(x, y, z), _pu);
    S.ga[s] = -1e6;
    S.gb[s] = 0;
    S.gc[s] = 0;
    S.gnx[s] = 0;
    S.gny[s] = 1;
    S.gnz[s] = 0;
    S.gmu[s] = RAG_CFG.friction;
    S.water[s] = NaN;
    _pRay.origin.x = x + u.x;
    _pRay.origin.y = y + u.y;
    _pRay.origin.z = z + u.z;
    _pRay.dir.x = -u.x;
    _pRay.dir.y = -u.y;
    _pRay.dir.z = -u.z;
    this.casts++;
    let hit: RAPIER_T.RayColliderHit | null = null;
    try {
      hit = this.ctx.physics.world.castRay(_pRay, 8, true, RAPIER.QueryFilterFlags.EXCLUDE_SENSORS, PLANET_RAY_GROUPS);
    } catch {
      hit = null;
    }
    if (!hit) return;
    const t = hit.timeOfImpact;
    const px = _pRay.origin.x - u.x * t, py = _pRay.origin.y - u.y * t, pz = _pRay.origin.z - u.z * t;
    if (u.y > 0.35) {
      S.ga[s] = py + (u.x * px + u.z * pz) / u.y;
      S.gb[s] = -u.x / u.y;
      S.gc[s] = -u.z / u.y;
      S.gnx[s] = u.x;
      S.gny[s] = u.y;
      S.gnz[s] = u.z;
    } else if (S.cT[s] <= 1) this.setPlane(b, px, py, pz, u.x, u.y, u.z, hit.collider, 3);
  }

  /** Ground plane under the body from 3 height samples (+ surface friction, water). */
  private refreshGround(b: Body, x: number, y: number, z: number): void {
    const S = this.solver!;
    const s = b.slot;
    const pl = this.radial();
    if (pl) {
      this.planetGround(b, pl, x, y, z);
      return;
    }
    const w = this.ctx.world;
    const x1 = x + 0.7, z1 = z;
    const x2 = x - 0.35, z2 = z + 0.6;
    const x3 = x - 0.35, z3 = z - 0.6;
    const h1 = this.hAt(x1, y, z1), h2 = this.hAt(x2, y, z2), h3 = this.hAt(x3, y, z3);
    const lo = Math.min(h1, h2, h3), hi = Math.max(h1, h2, h3);
    let gb = 0, gc = 0, ga: number;
    if (hi - lo > 2.5) {
      // discontinuity (deck edge, cliff, wall foot): flat at the median
      ga = h1 + h2 + h3 - lo - hi;
    } else {
      gb = (-(h2 - h1) * 0.6 - 0.6 * (h3 - h1)) / 1.26;
      gc = (1.05 * (h2 - h3)) / 1.26;
      gb = Math.max(-3, Math.min(3, gb));
      gc = Math.max(-3, Math.min(3, gc));
      ga = h1 - gb * x1 - gc * z1;
    }
    S.ga[s] = ga;
    S.gb[s] = gb;
    S.gc[s] = gc;
    const inv = 1 / Math.sqrt(gb * gb + 1 + gc * gc);
    S.gnx[s] = -gb * inv;
    S.gny[s] = inv;
    S.gnz[s] = -gc * inv;
    let mu = RAG_CFG.friction;
    try {
      const m = w.surfaceAt(x, z);
      if (m === 'sand' || m === 'snow' || m === 'grass' || m === 'dirt') mu = RAG_CFG.frictionSoft;
    } catch {
      /* no surface */
    }
    S.gmu[s] = mu;
    const wl = this.ctx.terrain?.waterAt?.(x, z);
    S.water[s] = wl === null || wl === undefined || !Number.isFinite(wl) ? NaN : wl;
  }

  /** Walkable height at (x, z) nearest below y (viaduct decks vs the street under them). */
  private hAt(x: number, y: number, z: number): number {
    const w = this.ctx.world;
    if (VOID_HOOK.n > 0 && VOID_HOOK.insideLocal(x, z)) return -1e4; // T2 hook (T2-N16): no ground inside a void
    const h = w.groundHeightNear ? w.groundHeightNear(x, y, z) : w.groundHeightAt(x, z);
    return Number.isFinite(h) ? h : -1e4;
  }

  /** Ball sweep from the old to the new centroid: the first collider hit becomes this step's contact plane. */
  private castSweep(b: Body, mx: number, my: number, mz: number): void {
    const world = this.ctx.physics.world;
    if (!this.ball) return;
    _pos.x = _c0[0];
    _pos.y = _c0[1];
    _pos.z = _c0[2];
    _vel.x = mx;
    _vel.y = my;
    _vel.z = mz;
    this.casts++;
    let hit: RAPIER_T.ColliderShapeCastHit | null = null;
    try {
      hit = world.castShape(_pos, _rot, _vel, this.ball, 0, 1, true, undefined, this.queryGroups, undefined, undefined, this.notGround);
    } catch {
      hit = null;
    }
    if (!hit) return;
    const n = hit.normal1;
    const nl = len3(n.x, n.y, n.z);
    if (!(nl > 1e-4)) return;
    // sanity: the contact must touch the swept ball (world-space witness); anything else is ignored, never teleports
    const toi = Math.max(0, Math.min(1, hit.time_of_impact));
    const w = hit.witness1;
    const bx = _c0[0] + mx * toi - w.x, by = _c0[1] + my * toi - w.y, bz = _c0[2] + mz * toi - w.z;
    if (bx * bx + by * by + bz * bz > (RAG_CFG.sweepRadius + 1.5) ** 2) return;
    this.setPlane(b, hit.witness1.x, hit.witness1.y, hit.witness1.z, n.x / nl, n.y / nl, n.z / nl, hit.collider, 4);
  }

  /** Slow bodies: every 6th step, the nearest non-ground collider within 0.6 m becomes the support plane. */
  private projectSupport(b: Body): void {
    const world = this.ctx.physics.world;
    _pos.x = _c1[0];
    _pos.y = _c1[1];
    _pos.z = _c1[2];
    this.casts++;
    let pr: RAPIER_T.PointColliderProjection | null = null;
    try {
      pr = world.projectPoint(_pos, true, undefined, this.queryGroups, undefined, undefined, this.notGround);
    } catch {
      pr = null;
    }
    if (!pr) return;
    let nx = _c1[0] - pr.point.x, ny = _c1[1] - pr.point.y, nz = _c1[2] - pr.point.z;
    const d = len3(nx, ny, nz);
    if (!pr.isInside && d > 0.6) return;
    if (d < 1e-4) return;
    if (pr.isInside) {
      nx = -nx;
      ny = -ny;
      nz = -nz;
    }
    this.setPlane(b, pr.point.x, pr.point.y, pr.point.z, nx / d, ny / d, nz / d, pr.collider, 8);
  }

  private setPlane(b: Body, px: number, py: number, pz: number, nx: number, ny: number, nz: number, col: RAPIER_T.Collider, steps: number): void {
    const S = this.solver!;
    const s = b.slot;
    S.cx[s] = px;
    S.cy[s] = py;
    S.cz[s] = pz;
    S.cnx[s] = nx;
    S.cny[s] = ny;
    S.cnz[s] = nz;
    S.cT[s] = steps;
    S.cmu[s] = 0.5;
    S.cvx[s] = 0;
    S.cvy[s] = 0;
    S.cvz[s] = 0;
    b.carrier = -1;
    const rb = col.parent();
    if (rb && rb.isDynamic()) {
      const lv = rb.linvel(this.rbL);
      const av = rb.angvel(this.rbA);
      const t = rb.translation(this.rbT);
      const rx = px - t.x, ry = py - t.y, rz = pz - t.z;
      S.cvx[s] = lv.x + av.y * rz - av.z * ry;
      S.cvy[s] = lv.y + av.z * rx - av.x * rz;
      S.cvz[s] = lv.z + av.x * ry - av.y * rx;
      b.carrier = rb.handle;
    }
  }

  /** Add a velocity (m/s) + a random tumble to an active body. */
  private kick(b: Body, vx: number, vy: number, vz: number, spin: number): void {
    const S = this.solver!;
    if (b.ice > 0) {
      // X06: the ice holds against a nudge; a real push shatters it
      if (len3(vx, vy, vz) < RAG_CFG.iceShatter) return;
      this.shatterIce(b);
      b.iceStand = false;
    }
    const base = b.slot * N3;
    S.centroid(b.slot, _c0);
    const wx = this.rng.range(-spin, spin), wy = this.rng.range(-spin, spin) * 0.5, wz = this.rng.range(-spin, spin);
    const cap = RAG_CFG.capBlast;
    for (let i = 0; i < NP; i++) {
      const q = base + i * 3;
      const rx = S.p[q] - _c0[0], ry = S.p[q + 1] - _c0[1], rz = S.p[q + 2] - _c0[2];
      let ux = (S.p[q] - S.o[q]) / DT + vx + wy * rz - wz * ry;
      let uy = (S.p[q + 1] - S.o[q + 1]) / DT + vy + wz * rx - wx * rz;
      let uz = (S.p[q + 2] - S.o[q + 2]) / DT + vz + wx * ry - wy * rx;
      const sp = len3(ux, uy, uz);
      if (sp > cap) {
        ux *= cap / sp;
        uy *= cap / sp;
        uz *= cap / sp;
      }
      S.o[q] = S.p[q] - ux * DT;
      S.o[q + 1] = S.p[q + 1] - uy * DT;
      S.o[q + 2] = S.p[q + 2] - uz * DT;
    }
    b.slow = 0;
    b.t = Math.min(b.t, 1);
    b.air = 0.01;
    b.fx0 = _c0[0];
    b.fz0 = _c0[2];
    b.flight = 0;
  }

  /** Impact: event, dust, ring + shake for big ones, limp after a hard one. */
  private impact(b: Body, speed: number): void {
    const S = this.solver!;
    const s = b.slot;
    const C = RAG_CFG;
    if (speed > C.limpImpact) b.conscious = false;
    if (b.impT > 0) return;
    b.impT = 0.14;
    const q = s * N3 + S.hitP[s] * 3;
    _v.set(S.p[q], S.p[q + 1], S.p[q + 2]);
    const onGround = S.hitK[s] === C_GROUND;
    let material = 'flesh';
    if (onGround) {
      try {
        material = this.ctx.world.surfaceAt(_v.x, _v.z);
      } catch {
        material = 'asphalt';
      }
    } else if (S.hitK[s] === C_PLANE) material = b.carrier >= 0 ? 'metal' : 'concrete';
    this.ctx.events.emit('ragdollImpact', { position: _v, speed, material });
    // human cannonball: a body this fast cracks what it hits (windows, car panels, props) through D01
    if (!onGround && speed > C.smashSpeed && this.dmgT <= 0 && this.ctx.damage) {
      this.dmgT = 0.12;
      try {
        this.ctx.damage.apply({ position: _v, radius: 1.1, impulse: speed * 0.8, kind: 'impact', source: 'ragdoll' });
      } catch {
        /* damage feature busy */
      }
    }
    // air record: the longest take-off → first landing flight of the session
    if (onGround && b.flight > 0.6) {
      const dist = len2(_v.x - b.fx0, _v.z - b.fz0);
      if (dist > this.stats.record && dist > 25) {
        this.stats.record = dist;
        if (this.recordT <= 0 && b.dist < 400) {
          this.recordT = 3;
          this.ctx.events.emit('toast', { text: `🪂 Air record: ${dist.toFixed(0)} m in ${b.flight.toFixed(1)} s`, ms: 2200 });
        }
      }
      b.flight = 0;
      b.fx0 = _v.x;
      b.fz0 = _v.z;
    }
    if (speed > C.dustSpeed && onGround) {
      this.ctx.fx.dust(_v, Math.min(1.6, 0.35 + speed / 30), 0xcbb89a);
      if (speed > C.ringSpeed) {
        for (let k = 0; k < 6; k++) {
          const a = (k / 6) * Math.PI * 2 + this.rng.range(-0.3, 0.3);
          _v2.set(_v.x + Math.cos(a) * 0.9, _v.y, _v.z + Math.sin(a) * 0.9);
          this.ctx.fx.dust(_v2, 0.5, 0xcbb89a);
        }
        if (this.shakeT <= 0 && this.camPos.distanceToSquared(_v) < 225) {
          this.shakeT = 0.25;
          this.ctx.cameraRig.shake(0.15, 0.25);
        }
      }
    }
  }

  /** Settle → frozen row (or freeze on the spot when forced by the cap). */
  private freeze(b: Body, forced: boolean): void {
    const S = this.solver!;
    const live = this.skin!.live;
    if (b.st !== ACTIVE) return;
    let frow = live.acquire(true);
    if (frow < 0 || this.frozenCount() >= this.frozenCap()) {
      this.evictFrozen();
      if (frow < 0) frow = live.acquire(true);
    }
    const base = b.slot * N3;
    if (frow < 0) {
      // no frozen row at all: the owner gets it back right now
      if (forced || b.t > 30) {
        this.returnNow(b);
      }
      return;
    }
    S.centroid(b.slot, _c0);
    b.ax = _c0[0];
    b.ay = _c0[1];
    b.az = _c0[2];
    for (let i = 0; i < N3; i += 3) {
      b.local[i] = S.p[base + i] - b.ax;
      b.local[i + 1] = S.p[base + i + 1] - b.ay;
      b.local[i + 2] = S.p[base + i + 2] - b.az;
    }
    skinBody(S.p, base, b.s, b.ax, b.ay, b.az, _skin, 0);
    live.writeRaw(frow, _skin, 0);
    live.writeRaw(b.row, _skin, 0); // the live row shows the same final pose until the frozen texture uploads
    b.frow = frow;
    b.st = FREEZING;
    b.freezeT = 0.32;
    this.lieDecision(b);
    // style: settled upright on something above the ground (seat, bench, roof)
    if (!forced) this.styleCheck(b);
    S.free(b.slot);
    this.slotBody[b.slot] = null;
    b.slot = -1;
    _v.set(b.ax, b.ay, b.az);
    this.ctx.events.emit('ragdollSettled', { position: _v });
  }

  private frozenCount(): number {
    let n = 0;
    for (const b of this.bodies) if (b.st === FROZEN || b.st === FREEZING) n++;
    return n;
  }

  /** Over the frozen budget: the oldest frozen body gets up (owner) or fades out (scenery). */
  private evictFrozen(): void {
    let old: Body | null = null;
    for (const b of this.bodies) if (b.st === FROZEN && !b.fading && b !== this.waking && (!old || b.seq < old.seq)) old = b;
    if (!old) return;
    if (old.owner?.onReturn) this.returnNow(old);
    else this.drop(old);
  }

  private lieDecision(b: Body): void {
    const ow = b.owner;
    if (!ow || !ow.onReturn) {
      b.lie = Infinity;
      return;
    }
    if (b.wantUp) {
      b.lie = 0;
      return;
    }
    if (ow.lieTime !== undefined) b.lie = ow.lieTime;
    else b.lie = this.rng.range(CONFIG.npc.lieMin, CONFIG.npc.lieMax) * RAG_CFG.lieMul;
  }

  private styleCheck(b: Body): void {
    const S = this.solver!;
    torsoFrameOf(S.p, b.slot * N3, _R, _C);
    if (_R[4] < 0.75) return; // torso up axis close to vertical
    const g = this.ctx.world.groundHeightAt(_C[0], _C[2]);
    const above = _C[1] - g;
    if (above < 0.9 * b.s) return; // just standing / sitting on the ground: not a stunt
    const kind = above > 2.2 ? 'roof' : 'seat';
    this.stats.styles++;
    _v.set(_C[0], _C[1], _C[2]);
    this.ctx.events.emit('ragdollStyle', { position: _v, kind });
    if (this.toastT <= 0) {
      this.toastT = 2;
      this.ctx.events.emit('toast', { text: kind === 'roof' ? '🎯 Stuck the landing! (on the roof)' : '🎯 Stuck the landing!', ms: 2200 });
    }
  }

  /** Frozen / freezing → active again (a blast or a car). */
  private wake(b: Body, vx: number, vy: number, vz: number, spin: number): boolean {
    const S = this.solver!;
    const live = this.skin!.live;
    if (b.ice > 0 && len3(vx, vy, vz) < RAG_CFG.iceShatter) return false; // X06: the ice holds
    if (b.st === FREEZING) {
      // the live row is still ours: just resume
    } else if (b.st !== FROZEN) return false;
    this.waking = b; // the slot hunt may freeze another body, which may evict the oldest frozen one: never this one
    const slot = this.allocSlot();
    this.waking = null;
    if (slot < 0) return false;
    let row = b.row >= 0 && !live.isFrozen(b.row) ? b.row : -1;
    if (row < 0) row = live.acquire(false);
    if (row < 0) {
      S.free(slot);
      return false;
    }
    const base = slot * N3;
    S.scale[slot] = b.s;
    for (let i = 0; i < N3; i += 3) {
      S.p[base + i] = b.ax + b.local[i];
      S.p[base + i + 1] = b.ay + b.local[i + 1];
      S.p[base + i + 2] = b.az + b.local[i + 2];
      S.o[base + i] = S.p[base + i];
      S.o[base + i + 1] = S.p[base + i + 1];
      S.o[base + i + 2] = S.p[base + i + 2];
      S.r[base + i] = S.p[base + i];
      S.r[base + i + 1] = S.p[base + i + 1];
      S.r[base + i + 2] = S.p[base + i + 2];
    }
    if (b.frow >= 0) live.release(b.frow);
    b.frow = -1;
    b.row = row;
    b.slot = slot;
    b.st = ACTIVE;
    b.t = 0;
    b.slow = 0;
    b.air = 0;
    b.lie = Infinity;
    b.wantUp = false;
    b.fading = false;
    b.fade = 1;
    b.groundStep = 0;
    this.slotBody[slot] = b;
    S.centroid(slot, _c0);
    this.refreshGround(b, _c0[0], _c0[1], _c0[2]);
    this.kick(b, vx, vy, vz, spin);
    return true;
  }

  /** The player's car ploughing through settled bodies: they fly again. */
  private carVsFrozen(): void {
    const sw = this.sweep;
    const reach = sw.reach();
    const r2 = reach * reach;
    for (let k = this.bodies.length - 1; k >= 0; k--) {
      const b = this.bodies[k];
      const icedActive = b.st === ACTIVE && b.ice > 0;
      if (b.st !== FROZEN && b.st !== FREEZING && !icedActive) continue;
      if ((b.ax - sw.pos.x) ** 2 + (b.az - sw.pos.z) ** 2 > r2) continue;
      if (!sw.test(b.ax, b.ay, b.az, 0.45 * b.s)) continue;
      const v = sw.vel;
      const sp = sw.speed;
      if (b.ice > 0) {
        // X06: an ice statue bursts at any speed
        this.shatterIce(b);
        b.iceStand = false;
      }
      if (icedActive) this.kick(b, v.x * 0.85, Math.min(9, 2.5 + sp * 0.15), v.z * 0.85, 3 + sp * 0.2);
      else this.wake(b, v.x * 0.85, Math.min(9, 2.5 + sp * 0.15), v.z * 0.85, 3 + sp * 0.2);
      b.source = 'car';
      _v.set(b.ax, b.ay, b.az);
      this.ctx.events.emit('npcHit', { position: _v, speed: sp });
    }
  }

  // ───────────────────────────── owners: lie → blend → get up ─────────────────────────────
  /** Pelvis pivot (from the torso) and the ground under it → out (x, ground y, z); sets b.yaw / b.front. */
  private pelvisGround(b: Body, out: THREE.Vector3): void {
    let minY = Infinity;
    let src: Float32Array = _X;
    let sb = 0;
    if (b.slot >= 0 && this.solver) {
      const S = this.solver, base = b.slot * N3;
      torsoFrameOf(S.p, base, _R, _C);
      for (let i = 1; i < N3; i += 3) minY = Math.min(minY, S.p[base + i]);
      src = S.p;
      sb = base;
    } else {
      for (let i = 0; i < N3; i += 3) {
        _X[i] = b.ax + b.local[i];
        _X[i + 1] = b.ay + b.local[i + 1];
        _X[i + 2] = b.az + b.local[i + 2];
        minY = Math.min(minY, _X[i + 1]);
      }
      torsoFrameOf(_X, 0, _R, _C);
    }
    const pv = PIVOTS[BONE.Pelvis];
    const lx = (pv[0] - TORSO_C[0]) * b.s, ly = (pv[1] - TORSO_C[1]) * b.s, lz = (pv[2] - TORSO_C[2]) * b.s;
    const x = _C[0] + _R[0] * lx + _R[3] * ly + _R[6] * lz;
    const z = _C[2] + _R[2] * lx + _R[5] * ly + _R[8] * lz;
    // ASK-T2-mxrcnaro: on a planet everything is measured along the radial up (lie on the sphere, not on world Y)
    const pl = this.radial();
    pfOn = !!pl;
    if (pl) {
      const y = _C[1] + _R[1] * lx + _R[4] * ly + _R[7] * lz;
      const u = pl.surfaceUp(_pp.set(x, y, z), _pfu);
      let minH = Infinity;
      for (let i = 0; i < N3; i += 3) minH = Math.min(minH, src[sb + i] * u.x + src[sb + i + 1] * u.y + src[sb + i + 2] * u.z);
      b.front = _R[6] * u.x + _R[7] * u.y + _R[8] * u.z < 0;
      const hd = _R[3] * u.x + _R[4] * u.y + _R[5] * u.z;
      _pf.set(_R[3] - u.x * hd, _R[4] - u.y * hd, _R[5] - u.z * hd);
      if (_pf.lengthSq() < 1e-6) {
        const cd = _R[6] * u.x + _R[7] * u.y + _R[8] * u.z;
        _pf.set(_R[6] - u.x * cd, _R[7] - u.y * cd, _R[8] - u.z * cd);
      }
      if (_pf.lengthSq() < 1e-8) _pf.set(1, 0, 0).addScaledVector(u, -u.x);
      _pf.normalize();
      if (!b.front) _pf.negate();
      _pfx.crossVectors(u, _pf);
      b.yaw = Math.atan2(_pf.x, _pf.z);
      const ph = x * u.x + y * u.y + z * u.z;
      out.set(x, y, z).addScaledVector(u, minH - 0.09 * b.s - 0.01 - ph);
      return;
    }
    // up axis = head direction; front = chest facing down
    const ux = _R[3], uz = _R[5];
    b.front = _R[7] < 0;
    b.yaw = b.front ? Math.atan2(ux, uz) : Math.atan2(-ux, -uz);
    if (ux * ux + uz * uz < 1e-4) b.yaw = Math.atan2(_R[6], _R[8]);
    // the surface it lies on: the ground, or a roof / bench / car it came to rest on (lowest particle − radius)
    const g = this.hAt(x, _C[1], z);
    out.set(x, Math.max(g, minY - 0.09 * b.s - 0.01), z);
  }

  /** Start the blend toward the lie pose (needs a slot + a live row; else an instant return). */
  private beginBlend(b: Body): void {
    const S = this.solver!;
    const live = this.skin!.live;
    this.pelvisGround(b, _v);
    const slot = S.alloc();
    const row = slot >= 0 ? live.acquire(false) : -1;
    if (slot < 0 || row < 0) {
      if (slot >= 0) S.free(slot);
      this.returnNow(b);
      return;
    }
    const base = slot * N3;
    S.scale[slot] = b.s;
    // start = the frozen pose, target = the lie clip placed at the pelvis, facing the body's yaw
    const src = b.front ? this.lieF : this.lieB;
    const c = Math.cos(b.yaw), sn = Math.sin(b.yaw);
    for (let i = 0; i < N3; i += 3) {
      const x = b.ax + b.local[i], y = b.ay + b.local[i + 1], z = b.az + b.local[i + 2];
      S.p[base + i] = x;
      S.p[base + i + 1] = y;
      S.p[base + i + 2] = z;
      S.r[base + i] = x;
      S.r[base + i + 1] = y;
      S.r[base + i + 2] = z;
      // local[0..38] = absolute start, local[39..77] = absolute target
      const mx = src[i] * b.s, my = src[i + 1] * b.s, mz = src[i + 2] * b.s;
      if (pfOn) {
        // ASK-T2-mxrcnaro: the lie clip in the planet's tangent frame (x = up × facing, y = up, z = facing)
        b.local[N3 + i] = _v.x + _pfx.x * mx + _pfu.x * my + _pf.x * mz;
        b.local[N3 + i + 1] = _v.y + _pfx.y * mx + _pfu.y * my + _pf.y * mz;
        b.local[N3 + i + 2] = _v.z + _pfx.z * mx + _pfu.z * my + _pf.z * mz;
        continue;
      }
      b.local[N3 + i] = _v.x + c * mx + sn * mz;
      b.local[N3 + i + 1] = _v.y + my;
      b.local[N3 + i + 2] = _v.z - sn * mx + c * mz;
      b.local[i] = x;
      b.local[i + 1] = y;
      b.local[i + 2] = z;
    }
    if (b.frow >= 0) live.release(b.frow);
    b.frow = -1;
    b.row = row;
    b.slot = slot;
    this.slotBody[slot] = b;
    b.st = BLEND;
    b.blendT = 0;
  }

  private stepBlend(b: Body, dt: number): void {
    const S = this.solver!;
    const base = b.slot * N3;
    b.blendT += dt;
    const k = sstep(b.blendT / RAG_CFG.blendTime);
    for (let i = 0; i < N3; i++) {
      S.r[base + i] = S.p[base + i];
      S.p[base + i] = b.local[i] + (b.local[N3 + i] - b.local[i]) * k;
    }
    if (b.blendT >= RAG_CFG.blendTime) this.finishReturn(b);
  }

  /** Blend done: the owner takes over at the lie pose (its get-up clip starts from exactly there). */
  private finishReturn(b: Body): void {
    const ow = b.owner;
    this.pelvisGround(b, _v);
    b.owner = null;
    const r: RagdollReturn = { x: _v.x, y: _v.y, z: _v.z, yaw: b.yaw, front: b.front, soot: b.soot };
    if (pfOn) {
      r.fwd = { x: _pf.x, y: _pf.y, z: _pf.z };
      r.up = { x: _pfu.x, y: _pfu.y, z: _pfu.z };
    }
    try {
      ow?.onReturn?.(r);
    } catch {
      /* owner gone */
    }
    // keep drawing for a frame or two so the owner's own mesh is up before this one disappears
    b.linger = 2;
  }

  /** No room for a blend: hand the body back on the spot. */
  private returnNow(b: Body): void {
    const ow = b.owner;
    this.pelvisGround(b, _v);
    b.owner = null;
    try {
      ow?.onReturn?.({ x: _v.x, y: _v.y, z: _v.z, yaw: b.yaw, front: b.front, soot: b.soot, fwd: pfOn ? { x: _pf.x, y: _pf.y, z: _pf.z } : undefined, up: pfOn ? { x: _pfu.x, y: _pfu.y, z: _pfu.z } : undefined });
    } catch {
      /* owner gone */
    }
    this.drop(b);
  }

  // ───────────────────────────── blasts ─────────────────────────────
  private onBlast(pos: THREE.Vector3, radius: number, force: number): void {
    if (!this.bodies.length || !(radius > 0)) return;
    const fm = force > 0 && force < 5 ? Math.max(0.6, Math.min(1.6, force)) : 1;
    this.impulseAt(pos, radius * 1.15, blastSpeed(radius) * fm, 0.5);
    for (const b of this.bodies) {
      if (b.st === GONE) continue;
      const d = len2(b.ax - pos.x, b.az - pos.z);
      if (d < radius * 1.5) b.soot = Math.max(b.soot, Math.min(1, 1.15 - d / (radius * 1.5)));
    }
  }

  private onOriginShift(dx: number, dz: number): void {
    const S = this.solver;
    for (const b of this.bodies) {
      b.capeX -= dx;
      b.capeZ -= dz;
      b.ax -= dx;
      b.az -= dz;
      if (b.slot >= 0 && S) S.shift(b.slot, dx, dz);
      if (b.st === BLEND) {
        for (let i = 0; i < N3 * 2; i += 3) {
          b.local[i] -= dx;
          b.local[i + 2] -= dz;
        }
      }
    }
    this.sweep.shift(dx, dz);
  }

  // ───────────────────────────── frame: timers + render ─────────────────────────────
  update(dt: number, alpha: number): void {
    const S = this.solver, R = this.render, skin = this.skin;
    if (!S || !R || !skin) return;
    const realDt = this.ctx.engine.realDt;
    const live = skin.live;
    this.shakeT -= realDt;
    this.toastT -= realDt;
    this.dmgT -= realDt;
    this.recordT -= realDt;
    this.iceSndT -= realDt;
    let iced = 0;
    // timers
    for (let k = this.bodies.length - 1; k >= 0; k--) {
      const b = this.bodies[k];
      if (b.linger > 0) {
        if (--b.linger <= 0) {
          this.drop(b);
          continue;
        }
      }
      if (b.ice > 0) iced++;
      if (b.st === FREEZING) {
        b.freezeT -= realDt;
        if (b.freezeT <= 0) {
          if (b.row >= 0) live.release(b.row);
          b.row = b.frow;
          b.st = FROZEN;
        }
      }
      if ((b.st === FROZEN || b.st === FREEZING) && b.lie !== Infinity && !(b.ice > 0)) {
        b.lie -= dt;
        if (b.lie <= 0 && b.st === FROZEN) this.beginBlend(b);
      }
      if (b.fading) {
        b.fade -= realDt;
        if (b.fade <= 0) {
          this.drop(b);
          continue;
        }
      }
    }
    // frozen budget (quality drop): the oldest fade / get up
    let frozen = 0;
    for (const b of this.bodies) if (b.st === FROZEN || b.st === FREEZING) frozen++;
    if (frozen > this.frozenCap()) {
      let old: Body | null = null;
      for (const b of this.bodies) if (b.st === FROZEN && !b.fading && !(b.ice > 0) && (!old || b.seq < old.seq)) old = b;
      if (old) {
        if (old.owner?.onReturn) this.beginBlend(old);
        else old.fading = true;
      }
    }
    // camera
    const cam = this.ctx.engine.camera;
    cam.updateMatrixWorld();
    this.camPos.setFromMatrixPosition(cam.matrixWorld);
    this.proj.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);
    this.frustum.setFromProjectionMatrix(this.proj);
    const C = RAG_CFG;
    // pass 1: anchors (active: interpolated + skinned into the live row), distances, hero threshold
    const heroCap = Math.min(C.heroCap, R.cap(0), this.heroD.length);
    let nh = 0;
    let active = 0;
    for (const b of this.bodies) {
      if (b.st === GONE) continue;
      if ((b.st === ACTIVE || b.st === BLEND) && b.slot >= 0) {
        if (b.st === ACTIVE) active++;
        const base = b.slot * N3;
        const a = b.st === BLEND ? 1 : alpha;
        for (let i = 0; i < N3; i++) _X[i] = S.r[base + i] + (S.p[base + i] - S.r[base + i]) * a;
        // anchor = torso centroid of the drawn pose
        let cx = 0, cy = 0, cz = 0;
        cx = (_X[0] + _X[3] + _X[6] + _X[9]) * 0.25;
        cy = (_X[1] + _X[4] + _X[7] + _X[10]) * 0.25;
        cz = (_X[2] + _X[5] + _X[8] + _X[11]) * 0.25;
        b.ax = cx;
        b.ay = cy;
        b.az = cz;
        skinBody(_X, 0, b.s, cx, cy, cz, _skin, 0);
        live.writeRaw(b.row, _skin, 0);
      }
      const d = len3(b.ax - this.camPos.x, b.ay - this.camPos.y, b.az - this.camPos.z);
      b.dist = d;
      if (d < C.heroDist && heroCap > 0) {
        // keep the heroCap nearest distances (insertion, sorted ascending)
        if (nh < heroCap) {
          let j = nh++;
          while (j > 0 && this.heroD[j - 1] > d) {
            this.heroD[j] = this.heroD[j - 1];
            j--;
          }
          this.heroD[j] = d;
        } else if (d < this.heroD[nh - 1]) {
          let j = nh - 1;
          while (j > 0 && this.heroD[j - 1] > d) {
            this.heroD[j] = this.heroD[j - 1];
            j--;
          }
          this.heroD[j] = d;
        }
      }
    }
    const heroMax = nh > 0 ? this.heroD[nh - 1] : -1;
    // pass 2: LOD + instances
    R.begin();
    for (const b of this.bodies) {
      if (b.st === GONE || b.row < 0) continue;
      const d = b.dist;
      if (d > C.cullDist) continue;
      this.sphere.center.set(b.ax, b.ay, b.az);
      this.sphere.radius = 1.3 * b.s + d * 0.02;
      if (!this.frustum.intersectsSphere(this.sphere)) continue;
      let lod = d <= heroMax && d < C.heroDist ? 0 : d < C.midDist ? 1 : 2;
      const fade = b.fading ? Math.max(0, b.fade) : 1;
      const iceOn = b.ice > 0 && b.iceApp !== null;
      const app = iceOn ? b.iceApp! : b.app, soot = iceOn ? 0 : b.soot;
      // C02 cape: lift from the anchor's speed (game m/s), streaming while it flies, settling as it slows
      let cape = 0;
      if (((app.ext ?? 0) & CAPE_BIT) !== 0 && !iceOn) {
        if (dt > 1e-5) {
          const sp = len3(b.ax - b.capeX, b.ay - b.capeY, b.az - b.capeZ) / dt;
          const want = sp > 60 ? 1 : Math.min(1, Math.sqrt(sp / 20));
          b.cape += (want - b.cape) * Math.min(1, dt * 6);
        }
        b.capeX = b.ax;
        b.capeY = b.ay;
        b.capeZ = b.az;
        cape = b.cape;
      }
      if (!R.push(lod, b.ax, b.ay, b.az, b.s, b.row, app, soot, fade, cape)) {
        lod = lod === 0 ? 1 : 2;
        if (!R.push(lod, b.ax, b.ay, b.az, b.s, b.row, app, soot, fade, cape) && lod === 1) R.push(2, b.ax, b.ay, b.az, b.s, b.row, app, soot, fade, cape);
      }
    }
    R.end();
    // rows written above are uploaded by the characters pool's update later this frame (it runs after us); without it, here
    if (!this.ctx.characters) live.update(realDt);
    const st = this.stats;
    st.active = active;
    st.frozen = frozen;
    st.cap = this.cap();
    st.drawCalls = R.drawCalls;
    st.iced = iced;
  }

  /** `ragdoll blast` look: a dust ring at the shock front + a punchy shake + a thump (no fire). */
  showBlast(p: THREE.Vector3, radius: number): void {
    const r = Math.min(4.5, 1 + radius * 0.15);
    for (let k = 0; k < 12; k++) {
      const a = (k / 12) * Math.PI * 2;
      _v2.set(p.x + Math.cos(a) * r, p.y + 0.2, p.z + Math.sin(a) * r);
      this.ctx.fx.dust(_v2, 1.1, 0xd8cfc0);
    }
    _v.copy(p);
    this.ctx.fx.dust(_v, 2.2, 0xcbb89a);
    this.ctx.cameraRig.shake(0.35, 0.5);
    this.ctx.events.emit('ragdollImpact', { position: _v, speed: 30, material: 'concrete' });
  }

  /** gca.json().features.ragdolls / `ragdoll status`. */
  json(): { active: number; frozen: number; iced: number; launched: number; styles: number; record: number; cap: number; solverMs: number; casts: number; drawCalls: number } {
    const s = this.stats;
    return { active: s.active, frozen: s.frozen, iced: s.iced, launched: s.launched, styles: s.styles, record: Math.round(s.record), cap: s.cap, solverMs: s.solverMs, casts: s.casts, drawCalls: s.drawCalls };
  }

  /** Debug / agent: one line. */
  describe(): string {
    const s = this.stats;
    return `ragdolls: ${s.active} active (cap ${s.cap}), ${s.frozen} frozen, ${s.launched} launched, ${s.styles} styles, solver ${s.solverMs} ms/step, ${s.casts} casts, ${s.drawCalls} draw calls`;
  }
}

