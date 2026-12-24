import * as THREE from 'three';
import { RAPIER, G, groups } from '../../core/Physics';
import { libMaterial, sharedStandard } from '../../core/materials';
import { warmMaterials } from '../../core/warm';
import { CONFIG } from '../../config';
import type { GameContext } from '../../game/contracts';
import { defineFeatureConfig, type FeatureSystem } from '../../game/features';
import { biomeIndexOf } from '../../terrain/biomes/registry';
import { newBiomeMix, sampleBiome, weightOf } from '../../terrain/gen/field';
import { ISLES_PAL } from '../../terrain/biomes/defs/b15-isles';
import { CloudSea, SEA_ISLES } from './cloudsea';
import { makeFallMaterial } from './fallMaterial';
import { anchorAngles, anchorLocal, beamGeometry, buildIsle, fallGeometry, fallsOf, HOUSE_WALLS, houseRoofGeometry, houseWallGeometry, impostorGeometry, linkGeometry, localAngle, topH, treeGeometry, type FallDef, type IsleBuild } from './geo';
import { DebrisPool, rockGeometry } from './debris';
import { Swifts, type SwiftHost } from './swifts';
import { ISLE, forIslesInRect, isleCand, rimR, type IsleRec } from './layout';
import { IsleSound } from './sound';
import { IsleTraffic } from './traffic';

export const NAME = 'isles';

/** B15 tunables (CONFIG.features.isles, live in ?debug). */
export const IC = defineFeatureConfig(NAME, {
  on: true,
  /** Real isle meshes: the N nearest (low / medium / high) within nearR m of the focus. */
  nearLow: 4,
  nearMed: 6,
  nearHigh: 8,
  nearR: 2600,
  /** Isle colliders within this rim distance (m) of the focus (dropped beyond × 1.3). */
  colR: 1600,
  /** Far impostors up to (m): low / medium / high. */
  farLow: 5500,
  farMed: 8000,
  farHigh: 11000,
  /** Chain links drawn within this distance of the camera (m); beyond: one rod. */
  linkR: 380,
  chainHp: 6000,
  bridgeHp: 4000,
  /** Bridges between isles whose rims are ≤ this far apart (m) and whose tops differ ≤ bridgeRise m. */
  bridgeGap: 450,
  bridgeRise: 80,
  /** Drift: speeds (m/s), max tilt (deg), seconds to reach it. */
  driftMin: 2,
  driftMax: 6,
  sinkMin: 1,
  sinkMax: 5,
  tiltMax: 25,
  tiltTime: 20,
  /** Seconds a car / walker survives below the kill line before the reset. */
  killDelay: 2.6,
  /** B15-b: swift flocks (14 birds each) low / medium / high; 0 = none. */
  swiftsLow: 2,
  swiftsMed: 4,
  swiftsHigh: 6,
  /** B15-b: chain links thrown per snap, rock chunks per isle collision (pools: 20 links, 16 rocks). */
  snapLinks: 5,
  collideRocks: 9,
  /** B15-b: trees / cottages slide when tan(tilt) > their friction (random in [slideMuMin, slideMuMax]). */
  slideMuMin: 0.16,
  slideMuMax: 0.5,
  /** B15 gap pass: cars on the isle roads + chain bridges (rail cars wanted, low / medium / high; ≤ 16). */
  traffic: true,
  trafficLow: 4,
  trafficMed: 8,
  trafficHigh: 12,
});

/** B15-b faller stride: kind, px py pz (LOCAL), vx vy vz, qx qy qz qw, wx wy wz, sx sy sz, colour, age. */
const FS = 19;
const FALLERS = 96;

interface Drift {
  t: number;
  /** ABSOLUTE offset from the rest pose. */
  ox: number;
  oy: number;
  oz: number;
  vx: number;
  vz: number;
  sink: number;
  /** Horizontal tilt axis and the current / max tilt (rad). */
  axX: number;
  axZ: number;
  tilt: number;
  tiltMax: number;
  spin: number;
  yaw: number;
  /** Next forced snap of a remaining chain (drift time, s). */
  snapAt: number;
  lastHit: number;
}

interface Fate {
  /** Per chain: cut param 0..1 along the chain (−1 = intact), cut time (game clock), hp. */
  tc: number[];
  at: number[];
  hp: number[];
  drift: Drift | null;
  fallen: boolean;
  /** B15-b: trees then cottages that slid off (per build item; reallocated if the build's counts differ). */
  gone: Uint8Array | null;
}

interface Live {
  I: IsleRec;
  fate: Fate;
  near: boolean;
  seen: number;
  build: IsleBuild | null;
  building: boolean;
  mesh: THREE.Mesh | null;
  body: RAPIER.RigidBody | null;
  chainCols: (RAPIER.Collider | null)[];
  colBuilding: boolean;
  /** Local chain anchors (isle frame) + ABSOLUTE floor anchors. */
  anchors: THREE.Vector3[];
  floor: { x: number; z: number }[];
  pads: number[];
  falls: FallDef[];
  /** Current pose (LOCAL position, rotation). */
  pos: THREE.Vector3;
  quat: THREE.Quaternion;
  /** B15-b: per build item (trees then cottages) dx, dz, speed, friction, dy (isle frame); cottage colliders. */
  sl: Float32Array | null;
  houseCols: (RAPIER.Collider | null)[];
}

interface Bridge {
  key: string;
  a: number;
  b: number;
  /** ABSOLUTE pad points (deck level). */
  pa: THREE.Vector3;
  pb: THREE.Vector3;
  len: number;
  hp: number;
  /** Broken: split param 0..1, game time. */
  split: number;
  at: number;
  body: RAPIER.RigidBody | null;
  bodyA: RAPIER.RigidBody | null;
  bodyB: RAPIER.RigidBody | null;
  seen: number;
}

const UP = new THREE.Vector3(0, 1, 0);
const DOWN = new THREE.Vector3(0, -1, 0);
const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _s = new THREE.Vector3();
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _c = new THREE.Vector3();
const _d = new THREE.Vector3();
const _e = new THREE.Vector3();
const _bd = new THREE.Vector3();
const _bq = new THREE.Quaternion();
const _bs = new THREE.Vector3();
const _bm = new THREE.Matrix4();
const _tm = new THREE.Matrix4();
const _ca = new THREE.Vector3();
const _cb = new THREE.Vector3();
const _cc = new THREE.Vector3();
const _cd = new THREE.Vector3();
const _qa = new THREE.Quaternion();
const _qb = new THREE.Quaternion();
const _x = new THREE.Vector3();
const PLANK = 8;
const DECK_W = 10;
const _g = new THREE.Vector3();
const _hv = new THREE.Vector3();
const WALL_COLS = HOUSE_WALLS.map((h) => new THREE.Color(h));

/** A capacity-bounded InstancedMesh written front to back each rebuild. */
class Inst {
  readonly mesh: THREE.InstancedMesh;
  n = 0;
  constructor(geo: THREE.BufferGeometry, mat: THREE.Material, readonly cap: number, name: string, shadow = false, colors = false) {
    this.mesh = new THREE.InstancedMesh(geo, mat, cap);
    if (colors) {
      this.mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(cap * 3).fill(1), 3);
      this.mesh.instanceColor.setUsage(THREE.DynamicDrawUsage);
    }
    this.mesh.name = name;
    this.mesh.userData.owner = NAME;
    this.mesh.userData.noOriginShift = true;
    this.mesh.frustumCulled = false;
    this.mesh.count = 0;
    this.mesh.castShadow = shadow;
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  }
  begin(): void {
    this.n = 0;
  }
  push(m: THREE.Matrix4, c?: THREE.Color): void {
    if (this.n >= this.cap) return;
    if (c) this.mesh.setColorAt(this.n, c);
    this.mesh.setMatrixAt(this.n++, m);
  }
  /** A beam from a to b (LOCAL), thickness t (own temps: callers may pass any shared temp). */
  beam(a: THREE.Vector3, b: THREE.Vector3, t: number, t2 = t): void {
    _bd.subVectors(b, a);
    const L = _bd.length();
    if (L < 0.01) return;
    _bd.multiplyScalar(1 / L);
    _bq.setFromUnitVectors(UP, _bd);
    _bs.set(t, L, t2);
    _bm.compose(a, _bq, _bs);
    this.push(_bm);
  }
  end(): void {
    this.mesh.count = this.n;
    this.mesh.instanceMatrix.needsUpdate = true;
    if (this.mesh.instanceColor) this.mesh.instanceColor.needsUpdate = true;
  }
}

export class IslesSystem implements FeatureSystem {
  readonly name = NAME;
  readonly sound: IsleSound;
  readonly sea: CloudSea;
  /** The isles biome is around (weight > 0 within 12 km, checked every second). */
  active = false;
  /** Weight of the biome at the focus (0..1). */
  here = 0;
  readonly live = new Map<number, Live>();
  readonly fates = new Map<number, Fate>();
  readonly bridges = new Map<string, Bridge>();
  private valid = new Map<number, boolean>();
  private mix = newBiomeMix();
  private idx = -1;
  private offs: (() => void)[] = [];
  private activeT = 0;
  private refreshT = 0;
  private frame = 0;
  private clock = 0;
  private dirty = true;
  private chainsDirty = true;
  private lastCam = new THREE.Vector3(1e9, 0, 0);
  private killT = 0;
  private belowSea = false;
  private isleMat: THREE.Material;
  private ironMat: THREE.Material;
  private plankMat: THREE.Material;
  private fallMat: THREE.ShaderMaterial;
  private trees: Inst;
  private imps: Inst;
  private fallsI: Inst;
  private links: Inst;
  private rods: Inst;
  private planks: Inst;
  /** B15-b: cottages (walls with instance colours + roofs), swifts, physical debris, things falling off the isles. */
  private walls: Inst;
  private roofs: Inst;
  readonly swifts: Swifts;
  /** B15 gap pass: the falling sky road (cars on the isle roads and the chain bridges). */
  readonly traffic: IsleTraffic;
  private linkDebris: DebrisPool;
  private rockDebris: DebrisPool;
  private swiftMat: THREE.Material;
  private wallMat: THREE.Material;
  private fall = new Float32Array(FALLERS * FS);
  private nFall = 0;
  private puffT = 0;
  private swiftHost: SwiftHost;
  readonly stats = { isles: 0, near: 0, colliders: 0, bridges: 0, chainsCut: 0, drifting: 0, collisions: 0, fallen: 0, bridgesDropped: 0, kills: 0, slidOff: 0, links: 0, rocks: 0 };
  /** An isle kept loaded with colliders (a teleport onto it) until this clock time. */
  private pinKey = -1;
  private pinUntil = 0;
  /** Pending `isles cut` / `isles bridge drop` until the isles are loaded. */
  private queued: (() => void) | null = null;
  private queuedT = 0;

  constructor(readonly ctx: GameContext) {
    this.sound = new IsleSound(ctx);
    const low = ctx.quality?.level === 'low';
    this.sea = new CloudSea(low);
    this.isleMat = libMaterial('vc.flat');
    this.ironMat = sharedStandard({ color: ISLES_PAL.iron, roughness: 0.55, metalness: 0.55, flatShading: true });
    this.plankMat = sharedStandard({ color: ISLES_PAL.plank, roughness: 0.85, metalness: 0, flatShading: true });
    this.fallMat = makeFallMaterial();
    this.trees = new Inst(treeGeometry(), this.isleMat, 1400, 'isles.trees', true);
    this.imps = new Inst(impostorGeometry(), this.isleMat, 700, 'isles.far');
    this.fallsI = new Inst(fallGeometry(), this.fallMat, 900, 'isles.falls');
    this.links = new Inst(linkGeometry(), this.ironMat, 3200, 'isles.links');
    this.rods = new Inst(beamGeometry(), this.ironMat, 2400, 'isles.iron');
    this.planks = new Inst(beamGeometry(), this.plankMat, 1600, 'isles.planks');
    this.fallsI.mesh.renderOrder = 2;
    this.wallMat = libMaterial('ic.flat');
    this.walls = new Inst(houseWallGeometry(), this.wallMat, 160, 'isles.cottages', true, true);
    this.roofs = new Inst(houseRoofGeometry(), this.isleMat, 160, 'isles.roofs', true);
    this.swiftMat = sharedStandard({ color: 0x2b2833, roughness: 0.85, metalness: 0, flatShading: true, side: THREE.DoubleSide });
    this.swifts = new Swifts(this.swiftMat, Math.max(IC.swiftsLow, IC.swiftsMed, IC.swiftsHigh, 1));
    const linkGeo = this.links.mesh.geometry;
    this.linkDebris = new DebrisPool(ctx, {
      name: 'links', geometry: linkGeo, material: this.ironMat, cap: 20, life: 14,
      collider: () => RAPIER.ColliderDesc.cuboid(1.8, 3.2, 0.45).setDensity(380).setFriction(0.6).setRestitution(0.25),
    }, NAME);
    const rockGeo = rockGeometry(ISLES_PAL.rock, ISLES_PAL.underside);
    this.rockDebris = new DebrisPool(ctx, {
      name: 'rocks', geometry: rockGeo, material: this.isleMat, cap: 16, life: 22,
      collider: (i, sc) => {
        const r = 1.6 + (i % 4) * 1.15;
        sc.setScalar(r);
        return RAPIER.ColliderDesc.ball(r * 0.9).setDensity(650).setFriction(0.8).setRestitution(0.15);
      },
    }, NAME);
    this.swiftHost = { pickIsle: (ax, az, r, not, out) => this.pickIsle(ax, az, r, not, out) };
    this.traffic = new IsleTraffic(
      ctx,
      {
        live: this.live,
        bridges: this.bridges,
        focus: (out) => this.focus(out),
        deckAt: (B, u, out) => this.deckAt(B as Bridge, u, out),
        seaLevel: () => this.sea.level,
        puff: (p, size) => this.carPuff(p, size),
        target: () => {
          if (!IC.traffic) return 0;
          const q = this.ctx.quality?.level ?? 'medium';
          return Math.min(16, q === 'low' ? IC.trafficLow : q === 'high' ? IC.trafficHigh : IC.trafficMed);
        },
      },
      NAME,
    );
  }

  init(): void {
    const ctx = this.ctx;
    this.idx = biomeIndexOf('isles');
    ctx.engine.scene.add(this.sea.mesh, this.trees.mesh, this.imps.mesh, this.fallsI.mesh, this.links.mesh, this.rods.mesh, this.planks.mesh);
    ctx.engine.scene.add(this.walls.mesh, this.roofs.mesh, this.swifts.mesh, this.linkDebris.mesh, this.rockDebris.mesh);
    ctx.engine.scene.add(this.traffic.cars, this.traffic.buses);
    const ev = ctx.events;
    this.offs.push(
      ev.on('explosion', (e) => this.onBlast(e.position, e.radius)),
      ev.on('planeExplosion', (e) => {
        if (!e.replay) this.onBlast(e.position, e.radius);
      }),
      ev.on('impact', (e) => {
        const d = e.other?.data as { isles?: string; key?: number; c?: number } | undefined;
        if (d?.isles === 'chain' && d.key !== undefined && d.c !== undefined && e.speed > 10) this.damageChain(d.key, d.c, e.speed * e.speed * 5, e.position);
        else if (d?.isles === 'car' && d.c !== undefined && e.speed > 2) this.traffic.impact(d.c);
      }),
      ev.on('planeImpact', (e) => {
        if (!e.replay) this.onBlast(e.position, 14, 9000);
      }),
      ev.on('weaponHit', (e) => {
        if (!this.active) return;
        const dmg = e.kind === 'bullet' ? 160 : e.kind === 'beam' ? 220 : e.kind === 'explosion' ? 1800 : 300;
        this.hitNear(e.position, 5, dmg);
        this.traffic.hit(e.position);
      }),
      ev.on('physicsBudget.cleanup', () => {
        this.linkDebris.clear();
        this.rockDebris.clear();
        this.traffic.clearLoose();
      }),
      ev.on('originShift', (e) => {
        this.sea.onOriginShift(e.delta.x, e.delta.z);
        this.traffic.shift(e.delta.x, e.delta.z);
        for (let i = 0; i < this.nFall; i++) {
          this.fall[i * FS + 1] -= e.delta.x;
          this.fall[i * FS + 3] -= e.delta.z;
        }
        this.dirty = true;
        this.chainsDirty = true;
      }),
      ev.on('qualityChanged', ({ governed }) => {
        if (governed) return; // T1 hook (Z10): keyed on the level, which governed steps keep
        this.dirty = true;
      }),
    );
  }

  warmup(): void {
    warmMaterials(this.ctx, [
      { material: this.isleMat },
      { material: this.isleMat, instanced: true, shadow: true },
      { material: this.ironMat, instanced: true },
      { material: this.plankMat, instanced: true },
      { material: this.fallMat, instanced: true, geometry: this.fallsI.mesh.geometry },
      { material: this.sea.material, geometry: this.sea.mesh.geometry },
      { material: this.wallMat, instanced: 'color', shadow: true, geometry: this.walls.mesh.geometry },
      { material: this.ironMat, instanced: true, shadow: true },
      { material: this.swiftMat, instanced: true, geometry: this.swifts.mesh.geometry },
      ...this.traffic.warmList(),
    ]);
  }

  // ─────────────────────────────── queries ───────────────────────────────

  focus(out: THREE.Vector3): THREE.Vector3 {
    const f = this.ctx.control?.active?.focus ?? this.ctx.engine.camera.position;
    return out.copy(f);
  }

  /** The isles biome weight at an ABSOLUTE point. */
  weightAt(ax: number, az: number): number {
    if (this.idx < 0) return 0;
    return weightOf(sampleBiome(ax, az, CONFIG.game.seed, this.mix), this.idx);
  }

  /** Does this candidate exist (past the Edge, rim included)? Memoized. */
  isValid(I: IsleRec): boolean {
    const v = this.valid.get(I.key);
    if (v !== undefined) return v;
    let ok = this.weightAt(I.ax, I.az) >= ISLE.isleW;
    for (let k = 0; ok && k < 4; k++) {
      const a = (k / 4) * Math.PI * 2 + 0.4;
      const r = I.R * 1.25 + 40;
      if (this.weightAt(I.ax + Math.cos(a) * r, I.az + Math.sin(a) * r) < ISLE.isleW - 0.02) ok = false;
    }
    if (this.valid.size > 20000) this.valid.clear();
    this.valid.set(I.key, ok);
    return ok;
  }

  fateOf(I: IsleRec): Fate {
    let f = this.fates.get(I.key);
    if (!f) {
      f = { tc: new Array(I.chains).fill(-1), at: new Array(I.chains).fill(0), hp: new Array(I.chains).fill(IC.chainHp), drift: null, fallen: false, gone: null };
      this.fates.set(I.key, f);
    }
    return f;
  }

  /** ABSOLUTE centre of an isle now (rest pose + drift). */
  centreAbs(L: Live, out: THREE.Vector3): THREE.Vector3 {
    const d = L.fate.drift;
    return out.set(L.I.ax + (d?.ox ?? 0), L.I.top + (d?.oy ?? 0), L.I.az + (d?.oz ?? 0));
  }

  /** Every valid isle candidate near an ABSOLUTE point (r m), nearest first. */
  islesNear(ax: number, az: number, r: number): IsleRec[] {
    const out: IsleRec[] = [];
    forIslesInRect(CONFIG.game.seed, ax - r, az - r, ax + r, az + r, (I) => {
      if (this.isValid(I) && !this.fates.get(I.key)?.fallen) out.push(I);
    });
    out.sort((p, q) => (p.ax - ax) ** 2 + (p.az - az) ** 2 - ((q.ax - ax) ** 2 + (q.az - az) ** 2));
    return out;
  }

  // ─────────────────────────────── update ───────────────────────────────

  update(dt: number): void {
    const ctx = this.ctx;
    const realDt = ctx.engine.realDt ?? dt;
    this.frame++;
    this.clock += dt;
    if ((this.activeT -= realDt) <= 0) {
      this.activeT = 1;
      let w = 0;
      try {
        w = IC.on ? (ctx.terrain?.biomeWeightNear?.('isles', 12000) ?? 0) : 0;
        this.here = IC.on ? (ctx.terrain?.biomeWeightNear?.('isles', 1) ?? 0) : 0;
      } catch {
        w = 0;
      }
      const suspended = !!(ctx.terrain as unknown as { isSuspended?: boolean } | undefined)?.isSuspended;
      const was = this.active;
      this.active = w > 0 && !suspended;
      if (was && !this.active) this.clearAll();
      // fog weather raises the cloud sea
      const fog = ctx.env?.weather?.fog ?? 0;
      this.sea.level = ISLE.sea + 80 * Math.min(1, fog * 1.5);
    }
    const cam = ctx.engine.camera;
    this.sea.update(dt, cam, this.active, cam.far);
    if (!this.active) return;
    if ((this.refreshT -= realDt) <= 0) {
      this.refreshT = 0.5;
      this.refresh();
    }
    if (this.queued && (this.queuedT -= realDt) <= 0) {
      const q = this.queued;
      this.queued = null;
      q();
    }
    this.drift(dt);
    this.stepFallers(dt);
    this.poses();
    this.updateBridges(dt);
    this.traffic.update(dt);
    if (this.dirty) this.writeStatic();
    if (this.chainsDirty || cam.position.distanceToSquared(this.lastCam) > 64 || this.anyAnim()) this.writeChains();
    this.writeSeaShadows();
    this.killLine(realDt);
    // B15-b: physical debris + swifts
    const killY = this.sea.level - 60;
    this.linkDebris.update(dt, killY);
    this.rockDebris.update(dt, killY);
    this.stats.links = this.linkDebris.alive;
    this.stats.rocks = this.rockDebris.alive;
    const q = ctx.quality?.level ?? 'medium';
    const flocks = this.stats.near >= 2 ? (q === 'low' ? IC.swiftsLow : q === 'high' ? IC.swiftsHigh : IC.swiftsMed) : 0;
    const o = ctx.origin.offset;
    const f = this.focus(_c);
    _d.set(cam.position.x + o.x, cam.position.y, cam.position.z + o.z);
    this.swifts.update(dt, this.swiftHost, flocks, f.x + o.x, f.z + o.z, o.x, o.z, _d);
  }

  /** Public SwiftHost entry (commands). */
  pickSwiftIsle(ax: number, az: number, r: number, not: number, out: Float64Array): number {
    return this.pickIsle(ax, az, r, not, out);
  }

  /** SwiftHost: a random near live isle within r of an ABSOLUTE point (not `not`); ABSOLUTE x, top, z, R → out. */
  private pickIsle(ax: number, az: number, r: number, not: number, out: Float64Array): number {
    let n = 0;
    for (const L of this.live.values()) {
      if (!L.near || L.fate.fallen || L.I.key === not) continue;
      this.centreAbs(L, _e);
      if ((_e.x - ax) ** 2 + (_e.z - az) ** 2 < r * r) n++;
    }
    if (!n) return -1;
    let pick = Math.floor(Math.random() * n);
    for (const L of this.live.values()) {
      if (!L.near || L.fate.fallen || L.I.key === not) continue;
      this.centreAbs(L, _e);
      if ((_e.x - ax) ** 2 + (_e.z - az) ** 2 >= r * r) continue;
      if (pick-- === 0) {
        out[0] = _e.x;
        out[1] = _e.y;
        out[2] = _e.z;
        out[3] = L.I.R;
        return L.I.key;
      }
    }
    return -1;
  }

  private anyAnim(): boolean {
    for (const L of this.live.values()) {
      if (L.fate.drift) return true;
      for (let c = 0; c < L.fate.tc.length; c++) if (L.fate.tc[c] >= 0 && this.clock - L.fate.at[c] < 4) return true;
    }
    for (const B of this.bridges.values()) if (B.split >= 0 && this.clock - B.at < 8) return true;
    return false;
  }

  /** Pick the live set: near meshes + far impostors; bridges between near isles; colliders near the focus. */
  private refresh(): void {
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    const f = this.focus(_a);
    const fx = f.x + o.x;
    const fz = f.z + o.z;
    const q = ctx.quality?.level ?? 'medium';
    const far = q === 'low' ? IC.farLow : q === 'high' ? IC.farHigh : IC.farMed;
    const nearN = q === 'low' ? IC.nearLow : q === 'high' ? IC.nearHigh : IC.nearMed;
    const list = this.islesNear(fx, fz, far);
    this.stats.isles = list.length;
    const stamp = this.frame;
    let nNear = 0;
    for (const I of list) {
      let L = this.live.get(I.key);
      if (!L) {
        L = this.makeLive(I);
        this.live.set(I.key, L);
        this.dirty = true;
      }
      L.seen = stamp;
      const pinned = I.key === this.pinKey && this.clock < this.pinUntil;
      const d = pinned ? 0 : Math.sqrt((I.ax - fx) ** 2 + (I.az - fz) ** 2) - I.R;
      const near = pinned || (nNear < nearN && d < IC.nearR) || (!!L.fate.drift && d < IC.nearR * 1.6);
      if (near) nNear++;
      if (near !== L.near) {
        L.near = near;
        this.dirty = true;
        this.chainsDirty = true;
        if (!near) this.dropNear(L);
      }
      if (near && !L.build && !L.building) this.queueBuild(L);
      // colliders
      const wantCol = near && d < IC.colR;
      if (wantCol && !L.body && !L.colBuilding && L.build) this.queueColliders(L);
      else if (!near || d > IC.colR * 1.3) this.dropColliders(L);
    }
    // drifting isles stay live even when the list skipped them (fallen ones leave)
    for (const [k, L] of this.live) {
      if (L.seen === stamp) continue;
      if (L.fate.drift && !L.fate.fallen) continue;
      if (k === this.pinKey && this.clock < this.pinUntil) continue;
      this.dropNear(L);
      this.live.delete(k);
      this.dirty = true;
    }
    this.stats.near = nNear;
    this.refreshBridges(fx, fz);
  }

  private makeLive(I: IsleRec): Live {
    const fate = this.fateOf(I);
    const anchors = anchorAngles(I).map((th) => anchorLocal(I, th, new THREE.Vector3()));
    const floor: { x: number; z: number }[] = [];
    for (const a of anchors) {
      const h = Math.sqrt(a.x * a.x + a.z * a.z) || 1;
      // outward in the world frame (yaw applied), reaching the floor well beyond the rim
      const ux = a.x / h;
      const uz = a.z / h;
      const wx = ux * Math.cos(I.yaw) + uz * Math.sin(I.yaw);
      const wz = -ux * Math.sin(I.yaw) + uz * Math.cos(I.yaw);
      const reach = I.R * 0.6 + (I.top - ISLE.floor) * 0.42;
      floor.push({ x: I.ax + wx * reach, z: I.az + wz * reach });
    }
    return {
      I, fate, near: false, seen: 0, build: null, building: false, mesh: null, body: null, chainCols: [], colBuilding: false,
      anchors, floor, pads: this.padsOf(I), falls: fallsOf(I), pos: new THREE.Vector3(), quat: new THREE.Quaternion(),
      sl: null, houseCols: [],
    };
  }

  /** B15-b: slide state for a fresh build (friction per item; items that already slid off stay gone). */
  private initSlide(L: Live): void {
    const B = L.build;
    if (!B) return;
    const n = B.nTrees + B.nHouses;
    if (!L.fate.gone || L.fate.gone.length !== n) L.fate.gone = new Uint8Array(n);
    const sl = (L.sl = new Float32Array(n * 5));
    let h = L.I.key >>> 0;
    for (let i = 0; i < n; i++) {
      h = (Math.imul(h ^ (h >>> 15), 2246822519) + i) >>> 0;
      const r = (h & 0xffff) / 0xffff;
      // cottages give a little earlier than the rooted trees
      const mu = IC.slideMuMin + (IC.slideMuMax - IC.slideMuMin) * r * (i >= B.nTrees ? 0.75 : 1);
      sl[i * 5 + 3] = mu;
    }
  }

  private queueBuild(L: Live): void {
    L.building = true;
    const low = this.ctx.quality?.level === 'low';
    this.ctx.tasks.enqueue(NAME, () => {
      if (!this.live.has(L.I.key) || !L.near || L.build) {
        L.building = false;
        return true;
      }
      L.build = buildIsle(L.I, L.pads, low);
      L.building = false;
      const mesh = new THREE.Mesh(L.build.geo, this.isleMat);
      mesh.name = 'isles.isle';
      mesh.userData.owner = NAME;
      mesh.userData.noOriginShift = true;
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      mesh.matrixAutoUpdate = true;
      L.mesh = mesh;
      this.ctx.engine.scene.add(mesh);
      this.initSlide(L);
      this.dirty = true;
      return true;
    }, 1);
  }

  private dropNear(L: Live): void {
    this.dropColliders(L);
    if (L.mesh) {
      L.mesh.removeFromParent();
      L.mesh = null;
    }
    if (L.build) {
      L.build.geo.dispose();
      L.build = null;
    }
  }

  private queueColliders(L: Live): void {
    L.colBuilding = true;
    this.ctx.tasks.enqueue(NAME, () => {
      L.colBuilding = false;
      if (!L.build || !L.near || L.body || L.fate.fallen) return true;
      const ph = this.ctx.physics;
      const w = ph.world;
      const body = w.createRigidBody(RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(L.pos.x, L.pos.y, L.pos.z).setRotation({ x: L.quat.x, y: L.quat.y, z: L.quat.z, w: L.quat.w }));
      const desc = RAPIER.ColliderDesc.trimesh(L.build.colVerts, L.build.colIdx, RAPIER.TriMeshFlags.FIX_INTERNAL_EDGES).setCollisionGroups(groups(G.WORLD)).setFriction(0.9);
      ph.tag(w.createCollider(desc, body), { kind: 'ground', material: 'grass', data: { isles: 'isle', key: L.I.key } });
      L.body = body;
      // chain capsules (intact chains only), isle-local frame
      L.chainCols = [];
      for (let c = 0; c < L.anchors.length; c++) {
        L.chainCols.push(L.fate.tc[c] < 0 && !L.fate.drift ? this.chainCollider(L, c, body) : null);
      }
      // B15-b: one cuboid per cottage still standing where it was built
      L.houseCols = [];
      const H = L.build.houses;
      const nt = L.build.nTrees;
      for (let h = 0; h < L.build.nHouses; h++) {
        const k = h * 8;
        const moved = L.fate.gone?.[nt + h] || (L.sl && (L.sl[(nt + h) * 5] !== 0 || L.sl[(nt + h) * 5 + 1] !== 0));
        if (moved) {
          L.houseCols.push(null);
          continue;
        }
        _q.setFromAxisAngle(UP, H[k + 6]);
        const hd = RAPIER.ColliderDesc.cuboid(H[k + 3], H[k + 4] * 1.25, H[k + 5]).setTranslation(H[k], H[k + 1] + H[k + 4] * 1.25, H[k + 2]).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }).setCollisionGroups(groups(G.WORLD)).setFriction(0.7);
        const hc = w.createCollider(hd, body);
        ph.tag(hc, { kind: 'building', material: 'wood', data: { isles: 'cottage', key: L.I.key } });
        L.houseCols.push(hc);
      }
      this.stats.colliders++;
      return true;
    }, 1);
  }

  private chainCollider(L: Live, c: number, body: RAPIER.RigidBody): RAPIER.Collider | null {
    const I = L.I;
    const top = L.anchors[c];
    // floor anchor in the isle frame (rest pose)
    const F = L.floor[c];
    const dx = F.x - I.ax;
    const dz = F.z - I.az;
    const cs = Math.cos(I.yaw);
    const sn = Math.sin(I.yaw);
    _b.set(dx * cs - dz * sn, ISLE.floor - I.top, dx * sn + dz * cs);
    // only down to the cloud sea (nobody flies below it near a chain anyway)
    const t = Math.min(1, (top.y - (ISLE.sea - 40 - I.top)) / (top.y - _b.y));
    _b.lerpVectors(top, _b, t);
    _d.subVectors(_b, top);
    const len = _d.length();
    if (len < 2) return null;
    _d.multiplyScalar(1 / len);
    _q.setFromUnitVectors(UP, _d);
    _c.addVectors(top, _b).multiplyScalar(0.5);
    const desc = RAPIER.ColliderDesc.capsule(len / 2, 2.2).setTranslation(_c.x, _c.y, _c.z).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }).setCollisionGroups(groups(G.WORLD));
    const col = this.ctx.physics.world.createCollider(desc, body);
    this.ctx.physics.tag(col, { kind: 'misc', material: 'metal', data: { isles: 'chain', key: I.key, c } });
    return col;
  }

  private dropColliders(L: Live): void {
    if (!L.body) return;
    const ph = this.ctx.physics;
    ph.removeBody(L.body);
    L.body = null;
    L.chainCols = [];
    L.houseCols = [];
    this.stats.colliders = Math.max(0, this.stats.colliders - 1);
  }

  // ─────────────────────────────── poses ───────────────────────────────

  private poses(): void {
    const o = this.ctx.origin.offset;
    for (const L of this.live.values()) {
      const D = L.fate.drift;
      L.pos.set(L.I.ax + (D?.ox ?? 0) - o.x, L.I.top + (D?.oy ?? 0), L.I.az + (D?.oz ?? 0) - o.z);
      _q2.setFromAxisAngle(UP, L.I.yaw + (D?.yaw ?? 0));
      if (D && D.tilt !== 0) {
        _a.set(D.axX, 0, D.axZ);
        L.quat.setFromAxisAngle(_a, D.tilt).multiply(_q2);
      } else L.quat.copy(_q2);
      if (L.mesh) {
        L.mesh.position.copy(L.pos);
        L.mesh.quaternion.copy(L.quat);
      }
      if (L.body && D) {
        L.body.setNextKinematicTranslation(L.pos);
        L.body.setNextKinematicRotation(L.quat);
      }
    }
  }

  /** Static instance buffers: trees, impostors, falls (rebuilt on set changes, origin shifts and while drifting). */
  private writeStatic(): void {
    this.dirty = false;
    this.trees.begin();
    this.imps.begin();
    this.fallsI.begin();
    this.walls.begin();
    this.roofs.begin();
    let drifting = this.nFall > 0;
    for (const L of this.live.values()) {
      if (L.fate.fallen) continue;
      if (L.fate.drift) drifting = true;
      _m.compose(L.pos, L.quat, _s.set(1, 1, 1));
      if (L.near && L.build) {
        const T = L.build.trees;
        const gone = L.fate.gone;
        const sl = L.sl;
        for (let i = 0; i < L.build.nTrees; i++) {
          if (gone?.[i]) continue;
          const k = i * 5;
          const j = i * 5;
          let lean = 0;
          if (sl && sl[j + 2] > 0) lean = Math.min(0.35, sl[j + 2] * 0.03);
          _a.set(T[k] + (sl ? sl[j] : 0), T[k + 1] + (sl ? sl[j + 4] : 0), T[k + 2] + (sl ? sl[j + 1] : 0)).applyMatrix4(_m);
          _q2.setFromAxisAngle(UP, T[k + 4]).premultiply(L.quat);
          if (lean > 0) _q2.multiply(_qa.setFromAxisAngle(_x.set(1, 0, 0), lean));
          _e.setScalar(T[k + 3]);
          _tm.compose(_a, _q2, _e);
          this.trees.push(_tm);
        }
        const H = L.build.houses;
        const nt = L.build.nTrees;
        for (let h = 0; h < L.build.nHouses; h++) {
          if (gone?.[nt + h]) continue;
          const k = h * 8;
          const j = (nt + h) * 5;
          const dx = sl ? sl[j] : 0;
          const dz = sl ? sl[j + 1] : 0;
          _a.set(H[k] + dx, H[k + 1] + (sl ? sl[j + 4] : 0), H[k + 2] + dz).applyMatrix4(_m);
          // a sliding cottage slews round as it goes
          const slew = (h & 1 ? 1 : -1) * Math.sqrt(dx * dx + dz * dz) * 0.012;
          _q2.setFromAxisAngle(UP, H[k + 6] + slew).premultiply(L.quat);
          _e.set(H[k + 3], H[k + 4], H[k + 5]);
          _tm.compose(_a, _q2, _e);
          this.walls.push(_tm, WALL_COLS[H[k + 7] | 0] ?? WALL_COLS[0]);
          this.roofs.push(_tm);
        }
      } else if (!L.near) {
        _e.set(L.I.R, L.I.depth, L.I.R);
        _c.copy(L.pos);
        _tm.compose(_c, L.quat, _e);
        this.imps.push(_tm);
      }
      // waterfalls (near and far)
      for (const F of L.falls) {
        _a.set(F.x, F.y, F.z).applyMatrix4(_m);
        // ribbon local +z → outward (local angle th), widths in x, drop in y
        _q2.setFromAxisAngle(UP, Math.PI / 2 - F.th).premultiply(L.quat);
        _e.set(F.width, F.len, F.len);
        _tm.compose(_a, _q2, _e);
        this.fallsI.push(_tm);
      }
    }
    this.writeFallers();
    this.trees.end();
    this.imps.end();
    this.fallsI.end();
    this.walls.end();
    this.roofs.end();
    if (drifting) this.dirty = true;
  }

  // ─────────────────────────────── chains ───────────────────────────────

  /** World (LOCAL) top + bottom of chain c of a live isle into a / b; returns the visible length param at the sea. */
  private chainEnds(L: Live, c: number, a: THREE.Vector3, b: THREE.Vector3): void {
    const o = this.ctx.origin.offset;
    _m.compose(L.pos, L.quat, _s.set(1, 1, 1));
    a.copy(L.anchors[c]).applyMatrix4(_m);
    b.set(L.floor[c].x - o.x, ISLE.floor, L.floor[c].z - o.z);
  }

  private writeChains(): void {
    this.chainsDirty = false;
    const cam = this.ctx.engine.camera.position;
    this.lastCam.copy(cam);
    const LR = IC.linkR;
    this.links.begin();
    this.rods.begin();
    let cut = 0;
    for (const L of this.live.values()) {
      if (!L.near || L.fate.fallen) continue;
      for (let c = 0; c < L.anchors.length; c++) {
        this.chainEnds(L, c, _ca, _cb);
        const seaY = this.sea.level - 30;
        const full = _ca.distanceTo(_cb);
        const tc = L.fate.tc[c];
        if (tc < 0) {
          const t = Math.min(1, (_ca.y - seaY) / Math.max(1, _ca.y - _cb.y));
          _cc.lerpVectors(_ca, _cb, t);
          this.drawChain(_ca, _cc, cam, LR);
          continue;
        }
        cut++;
        const dt = this.clock - L.fate.at[c];
        // upper part: dangles from the isle, swinging down with a damped overshoot
        _cd.subVectors(_cb, _ca).normalize();
        const cosPhi = Math.max(-1, Math.min(1, _cd.dot(DOWN)));
        const phi0 = Math.acos(cosPhi);
        _x.copy(_cd).addScaledVector(DOWN, -cosPhi);
        if (_x.lengthSq() < 1e-6) _x.set(1, 0, 0);
        _x.normalize();
        const phi = phi0 * Math.exp(-1.3 * dt) * Math.cos(3.1 * dt);
        _cc.copy(DOWN).multiplyScalar(Math.cos(phi)).addScaledVector(_x, Math.sin(phi));
        const up = Math.min(tc * full, Math.max(10, _ca.y - seaY));
        _cc.multiplyScalar(up).add(_ca);
        this.drawChain(_ca, _cc, cam, LR);
        // lower part: falls away for a moment, then it is gone under the clouds
        if (dt < 1.6) {
          _cc.lerpVectors(_ca, _cb, tc);
          _cc.y -= 4.9 * dt * dt;
          if (_cc.y > seaY) {
            _cd.lerpVectors(_cc, _cb, Math.min(1, (_cc.y - seaY) / Math.max(1, _cc.y - _cb.y)));
            this.drawChain(_cc, _cd, cam, LR);
          }
        }
      }
    }
    this.stats.chainsCut = cut;
    this.writeBridges();
    this.links.end();
    this.rods.end();
  }

  /** Links within LR of the camera, a rod for the rest. */
  private drawChain(a: THREE.Vector3, b: THREE.Vector3, cam: THREE.Vector3, LR: number): void {
    _d.subVectors(b, a);
    const L = _d.length();
    if (L < 1) return;
    _d.multiplyScalar(1 / L);
    const t = Math.max(0, Math.min(L, _e.subVectors(cam, a).dot(_d)));
    const px = a.x + _d.x * t - cam.x;
    const py = a.y + _d.y * t - cam.y;
    const pz = a.z + _d.z * t - cam.z;
    const dist2 = px * px + py * py + pz * pz;
    if (dist2 > LR * LR) {
      this.rods.beam(a, b, 1.6);
      return;
    }
    const half = Math.sqrt(LR * LR - dist2);
    const t0 = Math.max(0, t - half);
    const t1 = Math.min(L, t + half);
    if (t0 > 1) this.rods.beam(a, _c.copy(a).addScaledVector(_d, t0), 1.6);
    if (t1 < L - 1) this.rods.beam(_c.copy(a).addScaledVector(_d, t1), b, 1.6);
    _q.setFromUnitVectors(UP, _d);
    const step = 5.2;
    const k0 = Math.floor(t0 / step);
    const k1 = Math.ceil(t1 / step);
    _s.set(1, 1, 1);
    for (let k = k0; k <= k1; k++) {
      if (k * step + step * 0.5 > L) break;
      _q2.setFromAxisAngle(UP, k % 2 ? Math.PI / 2 : 0).premultiply(_q);
      _c.copy(a).addScaledVector(_d, k * step + step * 0.5);
      _m.compose(_c, _q2, _s);
      this.links.push(_m);
    }
  }

  private writeSeaShadows(): void {
    let i = 0;
    const cam = this.ctx.engine.camera.position;
    // the nearest isles first (the live map is roughly nearest-first: near ones)
    for (const L of this.live.values()) {
      if (i >= SEA_ISLES) break;
      if (L.fate.fallen || !L.near) continue;
      this.sea.setIsle(i++, L.pos.x, L.pos.z, L.I.R * 1.05, L.pos.y);
    }
    for (const L of this.live.values()) {
      if (i >= SEA_ISLES) break;
      if (L.fate.fallen || L.near) continue;
      if ((L.pos.x - cam.x) ** 2 + (L.pos.z - cam.z) ** 2 > 3000 * 3000) continue;
      this.sea.setIsle(i++, L.pos.x, L.pos.z, L.I.R * 1.05, L.pos.y);
    }
    for (; i < SEA_ISLES; i++) this.sea.setIsle(i, 0, 0, 0, 0);
  }

  // ─────────────────────────────── damage ───────────────────────────────

  /** An explosion at a LOCAL point: chains / bridges within reach take damage; a huge one snaps a whole isle loose. */
  private onBlast(p: THREE.Vector3, radius: number, dmgOverride?: number): void {
    if (!this.active || !(radius > 0)) return;
    const o0 = this.ctx.origin.offset;
    this.swifts.scatter(this.swiftHost, p.x + o0.x, p.y, p.z + o0.z, 250 + radius * 4);
    const reach = radius + 6;
    const base = dmgOverride ?? 2600 * Math.max(0.5, radius / 8);
    this.traffic.blast(p, radius);
    this.hitNear(p, reach, base);
    if (radius >= 60) {
      for (const L of this.live.values()) {
        if (L.fate.fallen || L.fate.drift) continue;
        if (L.pos.distanceTo(p) < L.I.R + radius) this.startDrift(L, p);
      }
    }
  }

  /** Damage every chain / bridge within r of a LOCAL point (falloff). */
  private hitNear(p: THREE.Vector3, r: number, dmg: number): void {
    if (!this.active) return;
    for (const L of this.live.values()) {
      if (!L.near || L.fate.fallen) continue;
      if (Math.abs(p.x - L.pos.x) + Math.abs(p.z - L.pos.z) > L.I.R * 3 + L.I.top - ISLE.floor + r) continue;
      for (let c = 0; c < L.anchors.length; c++) {
        if (L.fate.tc[c] >= 0) continue;
        this.chainEnds(L, c, _a, _b);
        const t = this.segParam(p, _a, _b);
        _c.lerpVectors(_a, _b, t);
        const d = _c.distanceTo(p);
        if (d > r + 2.5) continue;
        const k = 1 - 0.6 * Math.min(1, d / (r + 2.5));
        this.damageChain(L.I.key, c, dmg * k, _c, t);
      }
    }
    for (const B of this.bridges.values()) {
      if (B.split >= 0) continue;
      const o = this.ctx.origin.offset;
      _a.set(B.pa.x - o.x, B.pa.y, B.pa.z - o.z);
      _b.set(B.pb.x - o.x, B.pb.y, B.pb.z - o.z);
      const t = this.segParam(p, _a, _b);
      _c.lerpVectors(_a, _b, t);
      _c.y -= B.len * 0.02 * 4 * t * (1 - t);
      const d = _c.distanceTo(p);
      if (d > r + 4) continue;
      B.hp -= dmg * (1 - 0.6 * Math.min(1, d / (r + 4)));
      if (B.hp <= 0) this.breakBridge(B, t);
    }
  }

  private segParam(p: THREE.Vector3, a: THREE.Vector3, b: THREE.Vector3): number {
    _d.subVectors(b, a);
    const l2 = _d.lengthSq();
    if (l2 < 1e-6) return 0;
    return Math.max(0, Math.min(1, _e.subVectors(p, a).dot(_d) / l2));
  }

  /** Damage chain c of isle `key` (LOCAL hit point; t = param along it when known). */
  damageChain(key: number, c: number, dmg: number, at?: THREE.Vector3, t?: number): boolean {
    const L = this.live.get(key);
    if (!L || L.fate.tc[c] === undefined || L.fate.tc[c] >= 0) return false;
    L.fate.hp[c] -= dmg;
    if (L.fate.hp[c] > 0) {
      if (at) this.ctx.fx.sparks(at, UP, 0.6);
      return false;
    }
    let tt = t;
    if (tt === undefined) {
      this.chainEnds(L, c, _a, _b);
      tt = at ? this.segParam(at, _a, _b) : 0.25;
    }
    this.snapChain(L, c, Math.max(0.04, Math.min(0.96, tt)));
    return true;
  }

  private snapChain(L: Live, c: number, t: number): void {
    const F = L.fate;
    if (F.tc[c] >= 0) return;
    F.tc[c] = t;
    F.at[c] = this.clock;
    F.hp[c] = 0;
    const col = L.chainCols[c];
    if (col && L.body) {
      try {
        this.ctx.physics.removeCollider(col);
      } catch {
        /* gone */
      }
    }
    L.chainCols[c] = null;
    this.chainsDirty = true;
    this.chainEnds(L, c, _a, _b);
    _c.lerpVectors(_a, _b, t);
    const cam = this.ctx.engine.camera.position;
    const dist = _c.distanceTo(cam);
    this.ctx.fx.sparks(_c, UP, 1);
    this.ctx.fx.debrisBurst?.({ position: _c.clone(), velocity: new THREE.Vector3(0, -8, 0), count: 18, size: 1.6, kind: 'metal' });
    // B15-b: real links fly off the break (pooled bodies), whipping outward
    if (dist < 1500) {
      _d.subVectors(_b, _a).normalize();
      const nl = IC.snapLinks;
      for (let i = 0; i < nl; i++) {
        _e.copy(_c).addScaledVector(_d, (i - nl / 2) * 6.2);
        const out = 6 + Math.random() * 10;
        const a = Math.random() * Math.PI * 2;
        this.linkDebris.spawn(_e, Math.cos(a) * out, 3 + Math.random() * 9, Math.sin(a) * out, 2 + Math.random() * 4);
      }
    }
    this.sound.snap(dist);
    if (dist < 400) this.ctx.cameraRig.shake(0.35 * (1 - dist / 400), 0.5);
    this.ctx.events.emit('isles.chainSnap', { key: L.I.key, chain: c, left: F.tc.filter((v) => v < 0).length });
    // half the chains gone: the isle tilts toward the cut side and drifts
    const lost = F.tc.filter((v) => v >= 0).length;
    if (!F.drift && lost * 2 >= F.tc.length) this.startDrift(L, null);
  }

  /** The isle comes loose: tilt toward the cut side (or away from a blast), drift toward its neighbour, sink. */
  startDrift(L: Live, from: THREE.Vector3 | null): void {
    const F = L.fate;
    if (F.drift || F.fallen) return;
    const I = L.I;
    // the side that lost its chains (world frame)
    let sx = 0;
    let sz = 0;
    for (let c = 0; c < L.anchors.length; c++) {
      if (F.tc[c] < 0 && !from) continue;
      sx += L.floor[c].x - I.ax;
      sz += L.floor[c].z - I.az;
    }
    if (from) {
      const o = this.ctx.origin.offset;
      sx = I.ax - (from.x + o.x);
      sz = I.az - (from.z + o.z);
    }
    let l = Math.sqrt(sx * sx + sz * sz);
    if (l < 1e-3) {
      sx = Math.cos(I.yaw);
      sz = Math.sin(I.yaw);
      l = 1;
    }
    sx /= l;
    sz /= l;
    // drift toward the nearest neighbour when it lies roughly that way (a collision is the show)
    let best: IsleRec | null = null;
    let bd = Infinity;
    for (const N of this.islesNear(I.ax, I.az, 1300)) {
      if (N.key === I.key) continue;
      const dx = N.ax - I.ax;
      const dz = N.az - I.az;
      const d = Math.sqrt(dx * dx + dz * dz);
      if ((dx * sx + dz * sz) / d < -0.2) continue;
      if (Math.abs(N.top - I.top) > I.depth * 0.7 + 60) continue;
      if (d < bd) {
        bd = d;
        best = N;
      }
    }
    let vx = sx;
    let vz = sz;
    if (best) {
      vx = (best.ax - I.ax) / bd;
      vz = (best.az - I.az) / bd;
    }
    const speed = IC.driftMin + (IC.driftMax - IC.driftMin) * Math.random();
    F.drift = {
      t: 0, ox: 0, oy: 0, oz: 0, vx: vx * speed, vz: vz * speed,
      sink: IC.sinkMin + (IC.sinkMax - IC.sinkMin) * Math.random(),
      // tilt axis ⟂ the cut direction so the cut side goes down: axis = up × s
      axX: sz, axZ: -sx, tilt: 0, tiltMax: (IC.tiltMax * Math.PI) / 180 * (0.7 + 0.3 * Math.random()),
      spin: (Math.random() - 0.5) * 0.01, yaw: 0, snapAt: 1.2, lastHit: -99,
    };
    // the chain colliders go (the remaining chains snap one by one)
    if (L.body) {
      for (let c = 0; c < L.chainCols.length; c++) {
        const col = L.chainCols[c];
        if (col) {
          try {
            this.ctx.physics.removeCollider(col);
          } catch {
            /* gone */
          }
        }
        L.chainCols[c] = null;
      }
    }
    // its road traffic rides the tilting meadow; bridges to this isle break at its end
    this.traffic.onIsleDrift(I.key);
    for (const B of this.bridges.values()) {
      if (B.split >= 0) continue;
      if (B.a === I.key) this.breakBridge(B, 0.04);
      else if (B.b === I.key) this.breakBridge(B, 0.96);
    }
    this.dirty = true;
    this.stats.drifting++;
    this.ctx.events.emit('isles.drift', { key: I.key });
    const cam = this.ctx.engine.camera.position;
    if (L.pos.distanceTo(cam) < 3000) this.ctx.events.emit('toast', { text: '⛓️ The isle breaks loose: it tilts, drifts… and sinks' });
  }

  private drift(dt: number): void {
    if (dt <= 0) return;
    const cam = this.ctx.engine.camera.position;
    for (const L of this.live.values()) {
      const D = L.fate.drift;
      if (!D || L.fate.fallen) continue;
      D.t += dt;
      const ramp = Math.min(1, D.t / 6);
      D.ox += D.vx * ramp * dt;
      D.oz += D.vz * ramp * dt;
      D.oy -= D.sink * Math.min(1, D.t / 12) * (1 + D.t / 40) * dt;
      D.tilt = Math.min(D.tiltMax, D.tilt + (D.tiltMax / IC.tiltTime) * dt * (D.t < 2 ? D.t / 2 : 1));
      D.yaw += D.spin * dt;
      this.slide(L, D, dt);
      // the remaining chains give one by one
      if (D.t >= D.snapAt) {
        D.snapAt = D.t + 0.8 + Math.random() * 1.4;
        const F = L.fate;
        for (let c = 0; c < F.tc.length; c++)
          if (F.tc[c] < 0) {
            this.snapChain(L, c, 0.1 + Math.random() * 0.5);
            break;
          }
      }
      // collisions (4 Hz is plenty at a few m/s)
      if (((this.frame + L.I.key) & 7) === 0) this.contacts(L);
      // into the cloud sea
      const top = L.I.top + D.oy;
      if (top < this.sea.level - 40) this.sinkIsle(L, cam);
    }
  }

  // ─────────────────────────────── B15-b · sliding off ───────────────────────────────

  /** Trees and cottages of a tilting isle slide downhill (friction per item) and tumble over the rim. */
  private slide(L: Live, D: Drift, dt: number): void {
    const B = L.build;
    const sl = L.sl;
    const gone = L.fate.gone;
    if (!B || !sl || !gone) return;
    // gravity in the isle frame: its horizontal part is the downhill direction, |·| = sin(tilt)
    _qb.copy(L.quat).invert();
    _g.set(0, -1, 0).applyQuaternion(_qb);
    const sinT = Math.sqrt(_g.x * _g.x + _g.z * _g.z);
    const cosT = Math.max(0.2, -_g.y);
    if (sinT < 1e-3) return;
    const ux = _g.x / sinT;
    const uz = _g.z / sinT;
    const I = L.I;
    const nt = B.nTrees;
    const n = nt + B.nHouses;
    for (let i = 0; i < n; i++) {
      if (gone[i]) continue;
      const j = i * 5;
      let v = sl[j + 2];
      const mu = sl[j + 3];
      if (v <= 0 && sinT < mu * cosT) continue;
      v = Math.max(0, v + 9.81 * (sinT - mu * 0.6 * cosT) * dt);
      sl[j + 2] = v;
      if (v <= 0) continue;
      const house = i >= nt;
      const h = house ? i - nt : i;
      if (house) {
        const hc = L.houseCols[h];
        if (hc) {
          try {
            this.ctx.physics.removeCollider(hc);
          } catch {
            /* gone */
          }
          L.houseCols[h] = null;
        }
      }
      sl[j] += ux * v * dt;
      sl[j + 1] += uz * v * dt;
      const k = house ? h * 8 : h * 5;
      const bx = house ? B.houses[k] : B.trees[k];
      const by = house ? B.houses[k + 1] : B.trees[k + 1];
      const bz = house ? B.houses[k + 2] : B.trees[k + 2];
      const x = bx + sl[j];
      const z = bz + sl[j + 1];
      const r2 = x * x + z * z;
      const rim = rimR(I, Math.atan2(z, x));
      if (r2 < rim * rim * 0.94) {
        // the height follows the meadow: base y was topH(base) − lift, so dy = topH(now) − topH(base)
        sl[j + 4] = topH(I, x, z) - topH(I, bx, bz);
        continue;
      }
      // over the rim: it tumbles into the abyss
      gone[i] = 1;
      this.stats.slidOff++;
      _m.compose(L.pos, L.quat, _s.set(1, 1, 1));
      _a.set(x, by + sl[j + 4], z).applyMatrix4(_m);
      _hv.set(ux * v, 0, uz * v).applyQuaternion(L.quat);
      _hv.x += D.vx * Math.min(1, D.t / 6) + _hv.x * 0.3;
      _hv.z += D.vz * Math.min(1, D.t / 6) + _hv.z * 0.3;
      _hv.y = -D.sink + 1.5 + Math.random() * 2;
      if (house) {
        _qa.setFromAxisAngle(UP, B.houses[k + 6]).premultiply(L.quat);
        this.launch(1, _a, _hv, _qa, B.houses[k + 3], B.houses[k + 4], B.houses[k + 5], B.houses[k + 7]);
        const cam = this.ctx.engine.camera.position;
        const dist = _a.distanceTo(cam);
        if (dist < 900) {
          this.ctx.fx.debrisBurst?.({ position: _a.clone(), velocity: _hv.clone(), count: 14, size: 1.4, kind: 'panel' });
          this.ctx.fx.dust(_a, 1.4, 0xd8c8a8);
          this.sound.snap(dist * 1.6);
        }
      } else {
        _qa.setFromAxisAngle(UP, B.trees[k + 4]).premultiply(L.quat);
        const sc = B.trees[k + 3];
        this.launch(0, _a, _hv, _qa, sc, sc, sc, 0);
      }
      this.dirty = true;
    }
  }

  /** Shake everything loose on an isle (a collision): every item gets a shove downhill. */
  private jolt(L: Live, k: number): void {
    const sl = L.sl;
    if (!sl) return;
    for (let i = 2; i < sl.length; i += 5) sl[i] += k * (0.4 + Math.random() * 0.8);
  }

  /** Something falls off an isle: LOCAL position, velocity, orientation, scale, colour index. */
  private launch(kind: number, p: THREE.Vector3, v: THREE.Vector3, q: THREE.Quaternion, sx: number, sy: number, sz: number, colour: number): void {
    // full: recycle the oldest (index 0) by shifting the newest over it
    if (this.nFall >= FALLERS) this.removeFaller(0);
    const o = this.nFall++ * FS;
    const f = this.fall;
    f[o] = kind;
    f[o + 1] = p.x;
    f[o + 2] = p.y;
    f[o + 3] = p.z;
    f[o + 4] = v.x;
    f[o + 5] = v.y;
    f[o + 6] = v.z;
    f[o + 7] = q.x;
    f[o + 8] = q.y;
    f[o + 9] = q.z;
    f[o + 10] = q.w;
    // tumble: about a horizontal axis ⟂ to the motion, a little yaw
    const hl = Math.sqrt(v.x * v.x + v.z * v.z) || 1;
    const spin = kind === 1 ? 0.6 + Math.random() * 0.8 : 1 + Math.random() * 1.5;
    f[o + 11] = (v.z / hl) * spin;
    f[o + 12] = (Math.random() - 0.5) * 0.6;
    f[o + 13] = (-v.x / hl) * spin;
    f[o + 14] = sx;
    f[o + 15] = sy;
    f[o + 16] = sz;
    f[o + 17] = colour;
    f[o + 18] = 0;
  }

  private removeFaller(i: number): void {
    const last = --this.nFall;
    if (i !== last) this.fall.copyWithin(i * FS, last * FS, last * FS + FS);
  }

  /** Integrate the fallers (game time): gravity, tumble, gone under the cloud sea with a puff. */
  private stepFallers(dt: number): void {
    if (!this.nFall || dt <= 0) return;
    const f = this.fall;
    const killY = this.sea.level - 25;
    const cam = this.ctx.engine.camera.position;
    this.puffT -= dt;
    for (let i = this.nFall - 1; i >= 0; i--) {
      const o = i * FS;
      f[o + 5] -= 9.81 * dt;
      f[o + 4] *= 1 - 0.05 * dt;
      f[o + 6] *= 1 - 0.05 * dt;
      f[o + 1] += f[o + 4] * dt;
      f[o + 2] += f[o + 5] * dt;
      f[o + 3] += f[o + 6] * dt;
      f[o + 18] += dt;
      _qa.set(f[o + 7], f[o + 8], f[o + 9], f[o + 10]);
      _x.set(f[o + 11], f[o + 12], f[o + 13]);
      const w = _x.length();
      if (w > 1e-4) {
        _qb.setFromAxisAngle(_x.multiplyScalar(1 / w), w * dt);
        _qa.premultiply(_qb).normalize();
        f[o + 7] = _qa.x;
        f[o + 8] = _qa.y;
        f[o + 9] = _qa.z;
        f[o + 10] = _qa.w;
      }
      if (f[o + 2] < killY || f[o + 18] > 40) {
        if (f[o + 2] < killY && this.puffT <= 0) {
          _a.set(f[o + 1], this.sea.level + 4, f[o + 3]);
          if (_a.distanceToSquared(cam) < 2500 * 2500) {
            this.puffT = 0.25;
            this.ctx.fx.dust(_a, f[o] === 1 ? 2.2 : 1.2, 0xf4f0f8);
            this.sea.splash(_a.x, _a.z, f[o] === 1 ? 14 : 7, 4);
          }
        }
        this.removeFaller(i);
      }
    }
    this.dirty = true;
  }

  private writeFallers(): void {
    const f = this.fall;
    for (let i = 0; i < this.nFall; i++) {
      const o = i * FS;
      _a.set(f[o + 1], f[o + 2], f[o + 3]);
      _qa.set(f[o + 7], f[o + 8], f[o + 9], f[o + 10]);
      _e.set(f[o + 14], f[o + 15], f[o + 16]);
      _tm.compose(_a, _qa, _e);
      if (f[o] === 1) {
        this.walls.push(_tm, WALL_COLS[f[o + 17] | 0] ?? WALL_COLS[0]);
        this.roofs.push(_tm);
      } else this.trees.push(_tm);
    }
  }

  private contacts(L: Live): void {
    const D = L.fate.drift!;
    if (D.t - D.lastHit < 5) return;
    const I = L.I;
    const ax = I.ax + D.ox;
    const az = I.az + D.oz;
    const top = I.top + D.oy;
    for (const N of this.islesNear(ax, az, I.R + ISLE.rMax * 1.3 + 30)) {
      if (N.key === I.key) continue;
      const NL = this.live.get(N.key);
      const ND = NL?.fate.drift;
      const nx = N.ax + (ND?.ox ?? 0);
      const nz = N.az + (ND?.oz ?? 0);
      const ntop = N.top + (ND?.oy ?? 0);
      const dx = nx - ax;
      const dz = nz - az;
      const d = Math.sqrt(dx * dx + dz * dz);
      // hulls: the upper 60 % of each isle's depth is where they are wide
      const lo = Math.max(top - I.depth * 0.6, ntop - N.depth * 0.6);
      const hi = Math.min(top + 5, ntop + 5);
      if (hi < lo) continue;
      const reach = (rimR(I, localAngle(I.yaw, dx, dz)) + rimR(N, localAngle(N.yaw, -dx, -dz))) * 0.88;
      if (d > reach) continue;
      this.collide(L, N, NL ?? null, dx / d, dz / d, (lo + hi) / 2, d - reach);
      D.lastHit = D.t;
      return;
    }
  }

  /** L (drifting) hit isle N: dust, rock, a grinding rumble, slow motion when close; N comes loose too. */
  private collide(L: Live, N: IsleRec, NL: Live | null, nx: number, nz: number, y: number, pen: number): void {
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    const D = L.fate.drift!;
    const I = L.I;
    const r = rimR(I, localAngle(I.yaw, nx, nz));
    const p = new THREE.Vector3(I.ax + D.ox + nx * (r + pen / 2) - o.x, y, I.az + D.oz + nz * (r + pen / 2) - o.z);
    const cam = ctx.engine.camera.position;
    const dist = p.distanceTo(cam);
    this.stats.collisions++;
    ctx.events.emit('explosion', { position: p, radius: 35, force: 9e5 });
    ctx.fx.explosionEx?.({ position: p, radius: 30, kind: 'impact', nearSurface: null, light: false });
    for (let i = 0; i < 6; i++) {
      _a.set(p.x + (Math.random() - 0.5) * 60, p.y - Math.random() * 60, p.z + (Math.random() - 0.5) * 60);
      ctx.fx.dust(_a, 3, 0xb8a48a);
    }
    ctx.fx.debrisBurst?.({ position: p, velocity: new THREE.Vector3(nx * -4, -6, nz * -4), count: 40, size: 6, kind: 'panel' });
    // B15-b: boulders break off both rims (real bodies: they bounce off the isles below), meadows shaken loose
    if (dist < 3000) {
      const nr = IC.collideRocks;
      for (let i = 0; i < nr; i++) {
        const side = i % 2 ? 1 : -1;
        _a.set(p.x + (Math.random() - 0.5) * 40, p.y + 4 + Math.random() * 20, p.z + (Math.random() - 0.5) * 40);
        const sp = 6 + Math.random() * 14;
        // sideways along the seam, away from the drifter's centre for half of them
        this.rockDebris.spawn(_a, -nz * side * sp + nx * side * 4, 2 + Math.random() * 12, nx * side * sp + nz * side * 4, 0.5 + Math.random() * 2);
      }
    }
    this.jolt(L, 4);
    if (NL) this.jolt(NL, 5);
    this.sound.grind(dist);
    if (dist < 2600) {
      ctx.cameraRig.shake(Math.max(0.25, 1 - dist / 2600), 2.2);
      ctx.game.slowMo(0.3, 2.4);
      ctx.events.emit('toast', { text: '💥 Isle collision!' });
    }
    ctx.events.emit('isles.collide', { a: I.key, b: N.key });
    // bounce: the drifter loses most of its speed and turns away; the other isle is shoved loose
    D.vx = -nx * 0.8 + D.vx * 0.2;
    D.vz = -nz * 0.8 + D.vz * 0.2;
    D.sink += 1.5;
    D.tiltMax = Math.min(0.75, D.tiltMax + 0.12);
    const NLv = NL ?? this.liveOf(N);
    if (NLv && !NLv.fate.drift && !NLv.fate.fallen) {
      // every chain of the hit isle takes the shock; it comes loose in the push direction
      this.startDrift(NLv, p.clone().addScaledVector(_a.set(-nx, 0, -nz), 50));
      const ND = NLv.fate.drift as Drift | null;
      if (ND) {
        ND.vx = nx * 3.5;
        ND.vz = nz * 3.5;
      }
    }
  }

  private liveOf(N: IsleRec): Live | null {
    let L = this.live.get(N.key);
    if (!L) {
      L = this.makeLive(N);
      L.seen = this.frame;
      this.live.set(N.key, L);
    }
    return L;
  }

  private sinkIsle(L: Live, cam: THREE.Vector3): void {
    L.fate.fallen = true;
    this.stats.fallen++;
    const p = L.pos.clone();
    p.y = this.sea.level;
    this.sea.splash(p.x, p.z, L.I.R * 1.6, 30);
    for (let i = 0; i < 8; i++) {
      const a = (i / 8) * Math.PI * 2;
      _a.set(p.x + Math.cos(a) * L.I.R, p.y + 10, p.z + Math.sin(a) * L.I.R);
      this.ctx.fx.dust(_a, 4, 0xf4f0f8);
    }
    this.sound.puff(p.distanceTo(cam), L.I.R);
    this.dropNear(L);
    this.live.delete(L.I.key);
    this.dirty = true;
    this.chainsDirty = true;
    this.ctx.events.emit('isles.sunk', { key: L.I.key });
  }

  // ─────────────────────────────── bridges ───────────────────────────────

  /** Local angles of an isle's bridge pads (toward its bridged neighbours). */
  private padsOf(I: IsleRec): number[] {
    const out: number[] = [];
    for (const N of this.neighbours(I)) out.push(localAngle(I.yaw, N.ax - I.ax, N.az - I.az));
    return out;
  }

  /** Bridged neighbours: the nearest valid one within the gap (+ a second for big isles). Symmetric by construction. */
  neighbours(I: IsleRec): IsleRec[] {
    const out: IsleRec[] = [];
    if (I.kind === 2) return out;
    const seed = CONFIG.game.seed;
    const cand: { N: IsleRec; d: number }[] = [];
    for (let di = -1; di <= 1; di++)
      for (let dj = -1; dj <= 1; dj++) {
        if (!di && !dj) continue;
        const N = isleCand(seed, I.i + di, I.j + dj);
        if (!N || N.kind === 2 || !this.isValid(N)) continue;
        const d = Math.sqrt((N.ax - I.ax) ** 2 + (N.az - I.az) ** 2);
        const gap = d - rimR(I, localAngle(I.yaw, N.ax - I.ax, N.az - I.az)) - rimR(N, localAngle(N.yaw, I.ax - N.ax, I.az - N.az));
        if (gap < 25 || gap > IC.bridgeGap || Math.abs(N.top - I.top) > IC.bridgeRise) continue;
        cand.push({ N, d });
      }
    cand.sort((a, b) => a.d - b.d);
    // a link exists when it is among the 2 nearest of EITHER end (keeps it symmetric: both ends ask the same rule)
    for (const c of cand) if (this.rankOf(I, c.N) < 2 || this.rankOf(c.N, I) < 2) out.push(c.N);
    return out;
  }

  private rankOf(I: IsleRec, N: IsleRec): number {
    const seed = CONFIG.game.seed;
    const dN = (N.ax - I.ax) ** 2 + (N.az - I.az) ** 2;
    let rank = 0;
    for (let di = -1; di <= 1; di++)
      for (let dj = -1; dj <= 1; dj++) {
        if (!di && !dj) continue;
        const M = isleCand(seed, I.i + di, I.j + dj);
        if (!M || M.key === N.key || M.kind === 2 || !this.isValid(M)) continue;
        const d = Math.sqrt((M.ax - I.ax) ** 2 + (M.az - I.az) ** 2);
        const gap = d - rimR(I, localAngle(I.yaw, M.ax - I.ax, M.az - I.az)) - rimR(M, localAngle(M.yaw, I.ax - M.ax, I.az - M.az));
        if (gap < 25 || gap > IC.bridgeGap || Math.abs(M.top - I.top) > IC.bridgeRise) continue;
        if (d * d < dN) rank++;
      }
    return I.R > 150 ? rank - 1 : rank;
  }

  /** ABSOLUTE pad point of isle I toward N. */
  private padOf(I: IsleRec, N: IsleRec, out: THREE.Vector3): THREE.Vector3 {
    const th = localAngle(I.yaw, N.ax - I.ax, N.az - I.az);
    // inside the rim lip (ρ 0.86): the deck starts on the plateau and spans the lip (no 3 m step at the edge)
    const r = rimR(I, th) * 0.86;
    const lx = Math.cos(th) * r;
    const lz = Math.sin(th) * r;
    const y = I.top + topH(I, lx, lz) + 0.15;
    const cs = Math.cos(I.yaw);
    const sn = Math.sin(I.yaw);
    return out.set(I.ax + lx * cs + lz * sn, y, I.az - lx * sn + lz * cs);
  }

  private refreshBridges(fx: number, fz: number): void {
    const stamp = this.frame;
    for (const L of this.live.values()) {
      if (!L.near || L.fate.fallen) continue;
      for (const N of this.neighbours(L.I)) {
        const a = Math.min(L.I.key, N.key);
        const b = Math.max(L.I.key, N.key);
        const key = `${a}:${b}`;
        let B = this.bridges.get(key);
        if (!B) {
          const IA = a === L.I.key ? L.I : N;
          const IB = a === L.I.key ? N : L.I;
          const pa = this.padOf(IA, IB, new THREE.Vector3());
          const pb = this.padOf(IB, IA, new THREE.Vector3());
          const fA = this.fates.get(IA.key);
          const fB = this.fates.get(IB.key);
          B = { key, a, b, pa, pb, len: pa.distanceTo(pb), hp: IC.bridgeHp, split: -1, at: 0, body: null, bodyA: null, bodyB: null, seen: stamp };
          // an end already loose / gone: the bridge is down
          if (fA?.drift || fA?.fallen || fB?.drift || fB?.fallen) {
            B.split = fA?.drift || fA?.fallen ? 0.04 : 0.96;
            B.at = -100;
          }
          this.bridges.set(key, B);
          this.chainsDirty = true;
        }
        B.seen = stamp;
      }
    }
    for (const [k, B] of this.bridges) {
      if (B.seen === stamp) {
        const mid = (B.pa.x + B.pb.x) / 2 - fx;
        const midz = (B.pa.z + B.pb.z) / 2 - fz;
        const want = mid * mid + midz * midz < (IC.colR + B.len / 2) ** 2;
        if (want && !B.body && !B.bodyA && !B.bodyB) this.bridgeBodies(B);
        else if (!want) this.dropBridgeBodies(B);
        continue;
      }
      this.dropBridgeBodies(B);
      this.bridges.delete(k);
      this.chainsDirty = true;
    }
    this.stats.bridges = this.bridges.size;
  }

  private planksOf(B: Bridge): number {
    return Math.max(2, Math.ceil(B.len / PLANK));
  }

  /** Deck point u ∈ [0, 1] of an intact bridge (ABSOLUTE, sagging 2 %). */
  private deckAt(B: Bridge, u: number, out: THREE.Vector3): THREE.Vector3 {
    out.lerpVectors(B.pa, B.pb, u);
    out.y -= B.len * 0.02 * 4 * u * (1 - u);
    return out;
  }

  /** Kinematic bodies: one while intact (pivot = pa), two halves once broken (pivots pa / pb). */
  private bridgeBodies(B: Bridge): void {
    const w = this.ctx.physics.world;
    const o = this.ctx.origin.offset;
    const n = this.planksOf(B);
    const mk = (pivot: THREE.Vector3, from: number, to: number): RAPIER.RigidBody => {
      const body = w.createRigidBody(RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(pivot.x - o.x, pivot.y, pivot.z - o.z));
      for (let i = from; i < to; i++) {
        this.deckAt(B, (i + 0.5) / n, _a).sub(pivot);
        this.deckAt(B, i / n, _b);
        this.deckAt(B, (i + 1) / n, _c);
        _d.subVectors(_c, _b).normalize();
        // plank frame: x along the deck, y up
        _q.setFromUnitVectors(_e.set(1, 0, 0), _d);
        const desc = RAPIER.ColliderDesc.cuboid((B.len / n) * 0.5 + 0.15, 0.3, DECK_W / 2).setTranslation(_a.x, _a.y - 0.3, _a.z).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }).setCollisionGroups(groups(G.WORLD)).setFriction(0.9);
        this.ctx.physics.tag(w.createCollider(desc, body), { kind: 'road', material: 'wood', data: { isles: 'bridge', key: B.key } });
      }
      return body;
    };
    if (B.split < 0) B.body = mk(B.pa, 0, n);
    else {
      const k = Math.round(B.split * n);
      if (k > 0) B.bodyA = mk(B.pa, 0, k);
      if (k < n) B.bodyB = mk(B.pb, k, n);
    }
  }

  private dropBridgeBodies(B: Bridge): void {
    const ph = this.ctx.physics;
    if (B.body) ph.removeBody(B.body);
    if (B.bodyA) ph.removeBody(B.bodyA);
    if (B.bodyB) ph.removeBody(B.bodyB);
    B.body = B.bodyA = B.bodyB = null;
  }

  /** Break a bridge at param t: both halves swing down on their chains like pendulums. */
  breakBridge(B: Bridge, t: number): void {
    if (B.split >= 0) return;
    B.split = Math.max(0, Math.min(1, t));
    B.at = this.clock;
    const hadBody = !!B.body;
    this.dropBridgeBodies(B);
    if (hadBody) this.bridgeBodies(B);
    this.stats.bridgesDropped++;
    this.chainsDirty = true;
    const o = this.ctx.origin.offset;
    this.deckAt(B, B.split, _a);
    const p = new THREE.Vector3(_a.x - o.x, _a.y, _a.z - o.z);
    const dist = p.distanceTo(this.ctx.engine.camera.position);
    this.ctx.fx.debrisBurst?.({ position: p, velocity: new THREE.Vector3(0, -5, 0), count: 30, size: 2.5, kind: 'panel' });
    this.ctx.fx.dust(p, 1.5, 0xa07a52);
    this.sound.snap(dist);
    if (dist < 800) this.ctx.cameraRig.shake(0.5 * (1 - dist / 800), 0.8);
    // the falling sky road: the cars on the deck ride the swinging halves down into the clouds
    const cars = this.traffic.onBridgeBreak(B);
    if (cars > 0 && dist < 900) {
      this.ctx.game.slowMo(0.35, 1.8);
      this.ctx.events.emit('toast', { text: `🌉 The sky road falls: ${cars} ${cars === 1 ? 'car rides' : 'cars ride'} the deck into the clouds` });
    }
    this.ctx.events.emit('isles.bridgeDrop', { key: B.key });
  }

  /** Pendulum angle (rad, 0 = level → π/2 = hanging) of a broken half `dt` s after the break. */
  private swing(dt: number): number {
    if (dt <= 0) return 0;
    const w = 2.4;
    return (Math.PI / 2) * (1 - Math.exp(-0.9 * dt) * (Math.cos(w * dt) + (0.9 / w) * Math.sin(w * dt)));
  }

  private updateBridges(_dt: number): void {
    const o = this.ctx.origin.offset;
    for (const B of this.bridges.values()) {
      if (B.split < 0) continue;
      const dt = this.clock - B.at;
      for (const side of [0, 1] as const) {
        const body = side === 0 ? B.bodyA : B.bodyB;
        if (!body) continue;
        this.halfRotation(B, side, dt, _q);
        const pv = side === 0 ? B.pa : B.pb;
        body.setNextKinematicTranslation({ x: pv.x - o.x, y: pv.y, z: pv.z - o.z });
        body.setNextKinematicRotation(_q);
      }
    }
  }

  /** Rotation of half `side` about its pad: around the horizontal axis ⟂ the deck, free end down. */
  private halfRotation(B: Bridge, side: 0 | 1, dt: number, out: THREE.Quaternion): THREE.Quaternion {
    _d.subVectors(B.pb, B.pa);
    _d.y = 0;
    _d.normalize();
    // axis = up × dir (for side A the free end is +dir: rotate down = negative about that axis)
    _e.set(_d.z, 0, -_d.x);
    const ang = this.swing(dt) * (side === 0 ? 1 : -1);
    return out.setFromAxisAngle(_e, ang);
  }

  // writeBridges context (no closures per frame)
  private wB: Bridge | null = null;
  private wSideX = 0;
  private wSideZ = 0;

  /** A deck point of the bridge being written (u, lateral, up) → its current LOCAL position (half −1 = intact). */
  private place(u: number, lat: number, up: number, out: THREE.Vector3, half: number): THREE.Vector3 {
    const B = this.wB!;
    const o = this.ctx.origin.offset;
    this.deckAt(B, u, out);
    out.x += this.wSideX * lat;
    out.z += this.wSideZ * lat;
    out.y += up;
    if (half >= 0) {
      const pv = half === 0 ? B.pa : B.pb;
      out.sub(pv).applyQuaternion(half === 0 ? _qa : _qb).add(pv);
    }
    out.x -= o.x;
    out.z -= o.z;
    return out;
  }

  /** Planks, rails, posts and the suspension chains of every bridge (into planks + rods). */
  private writeBridges(): void {
    this.planks.begin();
    for (const B of this.bridges.values()) {
      this.wB = B;
      const n = this.planksOf(B);
      const k = B.split < 0 ? -1 : Math.round(B.split * n);
      const dt = this.clock - B.at;
      this.halfRotation(B, 0, dt, _qa);
      this.halfRotation(B, 1, dt, _qb);
      _d.subVectors(B.pb, B.pa).setY(0).normalize();
      this.wSideX = -_d.z;
      this.wSideZ = _d.x;
      for (let i = 0; i < n; i++) {
        const h = k < 0 ? -1 : i < k ? 0 : 1;
        this.place(i / n + 0.004, 0, -0.25, _a, h);
        this.place((i + 1) / n - 0.004, 0, -0.25, _b, h);
        // a plank: beam a → b, deck-wide (local x across the deck), 0.5 m thick
        _d.subVectors(_b, _a);
        const L = _d.length();
        if (L < 0.01) continue;
        _d.multiplyScalar(1 / L);
        _q.setFromUnitVectors(UP, _d);
        _e.set(this.wSideX, 0, this.wSideZ);
        if (h >= 0) _e.applyQuaternion(h === 0 ? _qa : _qb);
        _c.set(1, 0, 0).applyQuaternion(_q);
        _x.crossVectors(_c, _e);
        const roll = Math.atan2(_x.dot(_d), _c.dot(_e));
        _q2.setFromAxisAngle(_d, roll);
        _q.premultiply(_q2);
        _s.set(DECK_W, L, 0.5);
        _m.compose(_a, _q, _s);
        this.planks.push(_m);
        // side chains (rails) and hangers up to the main chains every other plank
        for (let side = 0; side < 2; side++) {
          const lat = side ? DECK_W / 2 - 0.3 : -DECK_W / 2 + 0.3;
          this.place(i / n, lat, 1.2, _a, h);
          this.place((i + 1) / n, lat, 1.2, _b, h);
          this.rods.beam(_a, _b, 0.35);
          if (i % 2 === 0) {
            const u = i / n;
            this.place(u, lat, 0, _a, h);
            this.place(u, lat, 18 - 16 * 4 * u * (1 - u), _b, h);
            this.rods.beam(_a, _b, 0.22);
          }
        }
      }
      // posts at both pads + the two main suspension chains (sagging between the post tops)
      const segs = Math.min(24, n);
      for (let side = 0; side < 2; side++) {
        const lat = side ? DECK_W / 2 + 0.6 : -DECK_W / 2 - 0.6;
        this.place(0, lat, -1, _a, -1);
        this.place(0, lat, 18, _b, -1);
        this.rods.beam(_a, _b, 1.4);
        this.place(1, lat, -1, _a, -1);
        this.place(1, lat, 18, _b, -1);
        this.rods.beam(_a, _b, 1.4);
        for (let sg = 0; sg < segs; sg++) {
          const u0 = sg / segs;
          const u1 = (sg + 1) / segs;
          const hh = k < 0 ? -1 : u0 < k / n ? 0 : 1;
          this.place(u0, lat, 18 - 16 * 4 * u0 * (1 - u0), _a, hh);
          this.place(u1, lat, 18 - 16 * 4 * u1 * (1 - u1), _b, hh);
          this.rods.beam(_a, _b, 0.7);
        }
      }
    }
    this.wB = null;
    this.planks.end();
  }

  // ─────────────────────────────── the kill line ───────────────────────────────

  private killLine(realDt: number): void {
    const ctx = this.ctx;
    const f = this.focus(_a);
    const grounded = ctx.game.mode === 'car' || ctx.control?.active?.id === 'foot';
    if (f.y < this.sea.level && !this.belowSea && this.here > 0.5) {
      // plunging into the cloud sea: a puff and a crater in the tops
      this.belowSea = true;
      this.sea.splash(f.x, f.z, 24, 8);
      _b.set(f.x, this.sea.level + 5, f.z);
      ctx.fx.dust(_b, 2.5, 0xf4f0f8);
      this.sound.puff(f.distanceTo(ctx.engine.camera.position), 10);
    } else if (f.y > this.sea.level + 20) this.belowSea = false;
    if (!grounded || ctx.game.state !== 'driving' || this.here < 0.5 || f.y > ISLE.kill) {
      this.killT = 0;
      return;
    }
    this.killT += realDt;
    if (this.killT >= IC.killDelay) {
      this.killT = -30;
      this.stats.kills++;
      ctx.events.emit('toast', { text: '☁️ Lost in the cloud sea' });
      ctx.game.requestReset({ keepScene: true }); // T4 hook (FR-0019)
    }
  }

  // ─────────────────────────────── commands API ───────────────────────────────

  /** Nearest live isle to the focus with chains left (or any). */
  nearestLive(pred: (L: Live) => boolean = () => true): Live | null {
    const f = this.focus(_a);
    let best: Live | null = null;
    let bd = Infinity;
    for (const L of this.live.values()) {
      if (L.fate.fallen || !L.near || !pred(L)) continue;
      const d = L.pos.distanceToSquared(f);
      if (d < bd) {
        bd = d;
        best = L;
      }
    }
    return best;
  }

  /** Snap half the chains (rounded up) of an isle, a beat apart. */
  cutIsle(L: Live): number {
    const F = L.fate;
    const idx: number[] = [];
    for (let c = 0; c < F.tc.length; c++) if (F.tc[c] < 0) idx.push(c);
    // the cut side: consecutive chains, so the tilt is clear
    const need = Math.max(1, Math.ceil(F.tc.length / 2) - (F.tc.length - idx.length));
    const pick = idx.slice(0, need);
    pick.forEach((c, i) => {
      setTimeout(() => {
        if (this.live.get(L.I.key) === L) this.snapChain(L, c, 0.15 + Math.random() * 0.4);
      }, i * 450);
    });
    return pick.length;
  }

  /** A car / anything vanishing into the cloud sea at a LOCAL point: a crater in the tops, a puff, a whump. */
  private carPuff(p: THREE.Vector3, size: number): void {
    this.sea.splash(p.x, p.z, size * 1.6, 8);
    this.ctx.fx.dust(p, size / 5, ISLES_PAL.cloud);
    this.sound.puff(p.distanceTo(this.ctx.engine.camera.position), size);
  }

  /**
   * R01 hook: the isles' road graph around the focus (ABSOLUTE): isle centres (top height, radius) and the chain
   * bridges between them (pads at deck level, intact or not). Each isle's dirt roads run from its centre to its pads.
   */
  isleGraph(): {
    isles: { key: number; x: number; z: number; top: number; R: number; drifting: boolean }[];
    links: { key: string; a: number; b: number; ax: number; ay: number; az: number; bx: number; by: number; bz: number; len: number; intact: boolean }[];
  } {
    const isles: { key: number; x: number; z: number; top: number; R: number; drifting: boolean }[] = [];
    for (const L of this.live.values()) {
      if (!L.near || L.fate.fallen) continue;
      isles.push({ key: L.I.key, x: L.I.ax, z: L.I.az, top: L.I.top, R: L.I.R, drifting: !!L.fate.drift });
    }
    const links: { key: string; a: number; b: number; ax: number; ay: number; az: number; bx: number; by: number; bz: number; len: number; intact: boolean }[] = [];
    for (const B of this.bridges.values()) {
      links.push({ key: B.key, a: B.a, b: B.b, ax: B.pa.x, ay: B.pa.y, az: B.pa.z, bx: B.pb.x, by: B.pb.y, bz: B.pb.z, len: B.len, intact: B.split < 0 });
    }
    return { isles, links };
  }

  nearestBridge(): Bridge | null {
    const f = this.focus(_a);
    const o = this.ctx.origin.offset;
    let best: Bridge | null = null;
    let bd = Infinity;
    for (const B of this.bridges.values()) {
      if (B.split >= 0) continue;
      const d = (B.pa.x + B.pb.x) / 2 - o.x - f.x;
      const dz = (B.pa.z + B.pb.z) / 2 - o.z - f.z;
      const dd = d * d + dz * dz;
      if (dd < bd) {
        bd = dd;
        best = B;
      }
    }
    return best;
  }

  /**
   * Load an isle NOW (mesh + colliders, synchronously) and keep it loaded for `seconds`: a teleport onto its top must
   * find the ground there on arrival.
   */
  prime(I: IsleRec, seconds = 15): void {
    let L = this.live.get(I.key);
    if (!L) {
      L = this.makeLive(I);
      this.live.set(I.key, L);
    }
    L.seen = this.frame;
    L.near = true;
    this.pinKey = I.key;
    this.pinUntil = this.clock + seconds;
    this.poses();
    if (!L.build) {
      L.build = buildIsle(I, L.pads, this.ctx.quality?.level === 'low');
      const mesh = new THREE.Mesh(L.build.geo, this.isleMat);
      mesh.name = 'isles.isle';
      mesh.userData.owner = NAME;
      mesh.userData.noOriginShift = true;
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      L.mesh = mesh;
      this.ctx.engine.scene.add(mesh);
      this.initSlide(L);
    }
    if (!L.body) {
      L.colBuilding = false;
      this.queueColliders(L);
      this.ctx.tasks.flush(NAME);
    }
    this.dirty = true;
    this.chainsDirty = true;
    this.poses();
  }

  /** Run `fn` once the isles around the focus are loaded (after a teleport). */
  whenLoaded(fn: () => void, delay = 3): void {
    this.queued = fn;
    this.queuedT = delay;
  }

  /** Every isle hangs again (session fates cleared). */
  restore(): void {
    this.clearAll();
    this.fates.clear();
    this.stats.chainsCut = this.stats.drifting = this.stats.fallen = this.stats.bridgesDropped = 0;
  }

  private clearAll(): void {
    this.traffic.clear();
    for (const L of this.live.values()) this.dropNear(L);
    this.live.clear();
    for (const B of this.bridges.values()) this.dropBridgeBodies(B);
    this.bridges.clear();
    this.ctx.tasks.cancel(NAME);
    for (const I of [this.trees, this.imps, this.fallsI, this.links, this.rods, this.planks, this.walls, this.roofs]) {
      I.begin();
      I.end();
    }
    this.nFall = 0;
    this.linkDebris.clear();
    this.rockDebris.clear();
    this.swifts.clear();
    this.dirty = true;
    this.chainsDirty = true;
  }

  status(): Record<string, unknown> {
    let near = 0;
    let drifting = 0;
    for (const L of this.live.values()) {
      if (L.near) near++;
      if (L.fate.drift) drifting++;
    }
    return {
      active: this.active,
      here: Math.round(this.here * 100) / 100,
      isles: this.stats.isles,
      near,
      drifting,
      fallen: this.stats.fallen,
      chainsCut: this.stats.chainsCut,
      bridges: this.bridges.size,
      bridgesDropped: this.stats.bridgesDropped,
      collisions: this.stats.collisions,
      colliders: this.stats.colliders,
      cloudSea: Math.round(this.sea.level),
      slidOff: this.stats.slidOff,
      falling: this.nFall,
      debris: { links: this.linkDebris.alive, rocks: this.rockDebris.alive },
      swifts: this.swifts.mesh.count,
      traffic: { ...this.traffic.stats },
      draws: { links: this.links.n, rods: this.rods.n, planks: this.planks.n, trees: this.trees.n, far: this.imps.n, falls: this.fallsI.n, cottages: this.walls.n },
    };
  }

  dispose(): void {
    for (const f of this.offs) f();
    this.offs.length = 0;
    this.clearAll();
    for (const I of [this.trees, this.imps, this.fallsI, this.links, this.rods, this.planks, this.walls, this.roofs]) {
      I.mesh.removeFromParent();
      I.mesh.geometry.dispose();
      I.mesh.dispose();
    }
    this.linkDebris.dispose(); // shares the links' geometry (disposed above)
    this.rockDebris.dispose();
    this.rockDebris.mesh.geometry.dispose();
    this.swifts.dispose();
    this.traffic.dispose();
    this.fallMat.dispose();
    this.sea.mesh.removeFromParent();
    this.sea.dispose();
    this.sound.dispose();
  }
}

declare module '../../core/events' {
  interface GameEvents {
    'isles.chainSnap': { key: number; chain: number; left: number };
    'isles.drift': { key: number };
    'isles.collide': { a: number; b: number };
    'isles.sunk': { key: number };
    'isles.bridgeDrop': { key: string };
  }
}
