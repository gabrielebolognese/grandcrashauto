import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import type { CameraOverride, CameraOverridePose, GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import { G, RAPIER, groups } from '../../core/Physics';
import { warmMaterials } from '../../core/warm';
import { reportError } from '../../core/debugOverlay';
import { ST, ST_MAT, type ScatterData } from '../../terrain/gen/scatterTypes';
import type { ScatterBreak } from '../../terrain/Scatter';
import type { StructureHandle } from '../collapse/types';
import type { DamageInput } from '../damage/types';
import { DAMAGE } from '../damage/config';
import { POWER } from './config';
import { BLADE_L, HUB_FWD, HUB_Y, PYLON_ATTACH, PYLON_H, PartMesh, bladeGeometry, nacelleGeometry, pylonCentredGeometry, towerHighGeometry, towerLowGeometry } from './parts';
import { Ropes } from './Ropes';
import { PowerSound } from './sound';
import { WindFarms } from './Farms';

/**
 * S11 · Wind turbines & power lines become physical.
 *  - Scatter turbines already have trunk colliders and break through the scatter (blasts, crashes, plane parts): the
 *    `turbine` interceptor takes every such break over and stages it here (the tower folds at the waist through a D03
 *    column, the nacelle tears loose, the three blades fly off spinning like boomerangs and cut what they hit).
 *  - A fast thing crossing a rotor disc (a jet clipping the blades) shears the rotor off: blades only.
 *  - Pylons (visual-only scatter) get box proxies within ~600 m (G.WORLD, `staticProp` / metal: cars crash into them,
 *    the D01 bridge turns that into an impact) and listen to every D01 apply ('damage.hit'): enough dp and the pylon
 *    goes over (D03 column, 30 t). Its cables snap (arc flash, sparks, electric D01 at both ends, whipping verlet
 *    ropes) and drag the next pylon down with p 0.75 after 0.5–1 s, up to 10 each way along the scatter cable spans.
 *  - The first pylon of a line takes the nearest loaded town's mains with it (S05 `cutPower`): flicker, then the lamps
 *    die street by street, windows last, until `power reset`.
 * Hidden scatter instances are persistent keys of the scatter's own broken map (re-applied when a chunk regenerates);
 * `power reset` restores them. Wreck parts are instanced (one draw per part kind) and physics bodies are capped.
 */

const CH = 128;
const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _v3 = new THREE.Vector3();
const _p = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _m = new THREE.Matrix4();
const _m2 = new THREE.Matrix4();
const _s = new THREE.Vector3();
const _up = new THREE.Vector3(0, 1, 0);
const _vel = new THREE.Vector3();
/** D01 apply inputs ONLY (listeners run nested and may reuse the other temps). */
const _apP = new THREE.Vector3();
const _apV = new THREE.Vector3();
const _arcP = new THREE.Vector3();
const _tr = { x: 0, y: 0, z: 0 };
const _rot = { x: 0, y: 0, z: 0, w: 1 };
const _lv = { x: 0, y: 0, z: 0 };

/** A turbine anywhere (scatter instance or wind-farm turbine). ABSOLUTE base. */
export interface TurbineRef {
  /** 0 scatter (cx, cz, i), 1 wind farm (farm index in cx, turbine in i). */
  src: 0 | 1;
  cx: number;
  cz: number;
  i: number;
  ax: number;
  ay: number;
  az: number;
  yaw: number;
  s: number;
  /** Offshore monopile below `ay` (m; 0 on land). */
  pile?: number;
}

/** Hooks of the wind-farm module (slice C) into the break pipeline. */
export interface FarmHooks {
  /** Hide the standing turbine (tower) / its rotor; true if it was standing. */
  hideTower(farm: number, k: number): boolean;
  hideRotor(farm: number, k: number): boolean;
}

interface PylonRec {
  key: number;
  cx: number;
  cz: number;
  i: number;
  ax: number;
  ay: number;
  az: number;
  yaw: number;
  col: RAPIER_T.Collider | null;
  dmg: number;
  seen: number;
}

export interface TurbRec extends TurbineRef {
  key: number;
  seen: number;
  rotor: boolean;
  /** Accumulated D01 dp (farm turbines). */
  dmg?: number;
}

interface Rig {
  kind: 0 | 1; // 0 turbine tower, 1 pylon
  slots: number[];
  parts: PartMesh[];
  handle: StructureHandle | null;
  yaw: number;
  s: number;
  dead: boolean;
}

interface Flyer {
  body: RAPIER_T.RigidBody | null;
  mesh: PartMesh;
  slot: number;
  blade: boolean;
  s: number;
  age: number;
  still: number;
  cutT: number;
  whoosh: number;
}

interface PendingBreak {
  t: number;
  cx: number;
  cz: number;
  i: number;
  ax: number;
  az: number;
  dx: number;
  dz: number;
  depth: number;
  chain: number;
  p: number;
}

interface PendingTurbine {
  ref: TurbineRef;
  rig: Rig;
  dx: number;
  dz: number;
  seg: number;
}

const ck = (cx: number, cz: number) => (cx + 32768) * 65536 + (cz + 32768);
const ik = (cx: number, cz: number, t: number, i: number) => ck(cx, cz) * 4096 + t * 256 + i;
const keyStr = (cx: number, cz: number, t: number, i: number) => cx + ',' + cz + ',' + t + ',' + i;

export class PowerSystem implements FeatureSystem {
  readonly name = 'power';
  readonly stats = { pylons: 0, turbines: 0, pylonsDown: 0, turbinesDown: 0, rotorsOff: 0, bodies: 0, ropes: 0, chains: 0, townsDark: 0, maxDomino: 0 };
  farms: FarmHooks | null = null;
  /** Slice C: the wind farms (S01 builder target). */
  windFarms: WindFarms | null = null;
  /** Wind-farm turbines near the focus (slice C fills it every scan). */
  farmTurbines: TurbRec[] = [];

  private towerLo!: PartMesh;
  private towerHi!: PartMesh;
  private nacelles!: PartMesh;
  private blades!: PartMesh;
  private pylons!: PartMesh;
  private ropes!: Ropes;
  private sound: PowerSound;
  private pylonRecs = new Map<number, PylonRec>();
  private turbRecs = new Map<number, TurbRec>();
  private pylonList: PylonRec[] = [];
  private turbList: TurbRec[] = [];
  private flyers: Flyer[] = [];
  private rigs: Rig[] = [];
  private pending: PendingBreak[] = [];
  private pendingTurb: PendingTurbine[] = [];
  /** Scatter keys this feature hid ("cx,cz,t,i"): `power reset` brings them back. */
  private hidden = new Set<string>();
  private chainTown = new Map<number, string | null>();
  private chainCount = new Map<number, number>();
  private nextChain = 1;
  private scanT = 0;
  private stamp = 0;
  private offs: (() => void)[] = [];
  private focus = new THREE.Vector3();
  private prevFocus = new THREE.Vector3();
  private haveFocus = false;
  private lastEvent = new THREE.Vector3();
  private lastEventT = -1e9;
  private time = 0;
  private watchT = 0;
  private camPos = new THREE.Vector3();
  private camLook = new THREE.Vector3();
  private camInit = false;
  private readonly watchCam: CameraOverride;
  private nbuf: number[] = [];
  private inited = false;

  constructor(readonly ctx: GameContext) {
    this.sound = new PowerSound(ctx);
    this.watchCam = {
      owner: 'power.watch', blendIn: 0.8, blendOut: 0.8, shake: true, cancellable: true,
      pose: (dt, out) => this.watchPose(dt, out),
      pivot: () => this.lastEvent,
      onEnd: () => {
        this.watchT = 0;
      },
    };
  }

  init(): void {
    const ctx = this.ctx;
    this.towerLo = new PartMesh(ctx, towerLowGeometry(), 24, 'towerLo');
    this.towerHi = new PartMesh(ctx, towerHighGeometry(), 24, 'towerHi');
    this.nacelles = new PartMesh(ctx, nacelleGeometry(), 24, 'nacelle');
    this.blades = new PartMesh(ctx, bladeGeometry(), 72, 'blade');
    this.pylons = new PartMesh(ctx, pylonCentredGeometry(), 64, 'pylon');
    this.ropes = new Ropes(ctx, 16);
    const scene = ctx.engine.scene;
    for (const p of [this.towerLo, this.towerHi, this.nacelles, this.blades, this.pylons]) scene.add(p.mesh);
    scene.add(this.ropes.lines);
    try {
      warmMaterials(ctx, [
        { material: this.pylons.mesh.material as THREE.Material, instanced: true, shadow: true, geometry: this.pylons.mesh.geometry },
        { material: this.ropes.lines.material as THREE.Material, line: true, geometry: this.ropes.lines.geometry },
      ]);
    } catch (err) {
      reportError('[power] warm-up failed', err);
    }
    const ev = ctx.events;
    this.offs.push(
      ev.on('damage.hit', (e) => this.onDamage(e.input)),
      ev.on('originShift', (e) => {
        const d = e.delta;
        this.prevFocus.x -= d.x;
        this.prevFocus.z -= d.z;
        this.focus.x -= d.x;
        this.focus.z -= d.z;
        this.lastEvent.x -= d.x;
        this.lastEvent.z -= d.z;
        this.camPos.x -= d.x;
        this.camPos.z -= d.z;
        this.camLook.x -= d.x;
        this.camLook.z -= d.z;
        this.ropes.shift(d.x, d.z);
      }),
      ev.on('damage.restored', (e) => {
        if (e.near) return;
        this.reset(false); // the scatter restores itself (restoreAll): only our wrecks go
      }),
      ev.on('physicsBudget.cleanup', () => this.clearWrecks()),
    );
    ctx.terrain?.scatterIntercept?.('turbine', (b) => this.onScatterTurbine(b));
    try {
      const wf = new WindFarms(ctx, this);
      this.windFarms = wf;
      this.farms = wf;
      this.resetFarms = () => wf.reset();
    } catch (err) {
      reportError('[power] wind farms failed', err);
    }
    this.inited = true;
  }

  // ─────────────────────────────── scan ───────────────────────────────

  private proxyR(): number {
    return this.ctx.quality.level === 'low' ? POWER.proxyRLow : POWER.proxyR;
  }

  private scan(): void {
    const T = this.ctx.terrain;
    if (!T?.scatterChunk) return;
    const o = this.ctx.origin.offset;
    const fx = this.focus.x + o.x, fz = this.focus.z + o.z;
    const R = this.proxyR();
    const R2 = R * R;
    const st = ++this.stamp;
    const c0 = Math.floor((fx - R) / CH), c1 = Math.floor((fx + R) / CH);
    const r0 = Math.floor((fz - R) / CH), r1 = Math.floor((fz + R) / CH);
    let np = this.pylonList.length;
    let nt = this.turbList.length;
    for (let cz = r0; cz <= r1; cz++) {
      for (let cx = c0; cx <= c1; cx++) {
        const D: ScatterData | null | undefined = T.scatterChunk(cx, cz);
        if (!D) continue;
        const M = D.mats;
        // pylons
        let cnt: number = D.counts[ST.pylon], off: number = D.offsets[ST.pylon];
        for (let i = 0; i < cnt; i++) {
          const m = (off + i) * ST_MAT;
          if (M[m] === 0 && M[m + 5] === 0 && M[m + 10] === 0) continue;
          const ax = cx * CH + M[m + 12], az = cz * CH + M[m + 14];
          if ((ax - fx) * (ax - fx) + (az - fz) * (az - fz) > R2) continue;
          const key = ik(cx, cz, ST.pylon, i);
          let r = this.pylonRecs.get(key);
          if (!r) {
            if (np >= POWER.maxPylons) continue;
            r = { key, cx, cz, i, ax, ay: M[m + 13], az, yaw: Math.atan2(M[m + 8], M[m + 10]), col: null, dmg: 0, seen: st };
            this.pylonRecs.set(key, r);
            this.pylonList.push(r);
            this.makePylonProxy(r);
            np++;
          }
          r.seen = st;
        }
        // turbines (no proxies: the scatter's trunk colliders exist; we keep them for the rotor-disc test)
        cnt = D.counts[ST.turbine];
        off = D.offsets[ST.turbine];
        for (let i = 0; i < cnt; i++) {
          const m = (off + i) * ST_MAT;
          if (M[m] === 0 && M[m + 5] === 0 && M[m + 10] === 0) continue;
          const ax = cx * CH + M[m + 12], az = cz * CH + M[m + 14];
          if ((ax - fx) * (ax - fx) + (az - fz) * (az - fz) > R2) continue;
          const key = ik(cx, cz, ST.turbine, i);
          let r = this.turbRecs.get(key);
          if (!r) {
            if (nt >= POWER.maxTurbines) continue;
            r = { key, src: 0, cx, cz, i, ax, ay: M[m + 13], az, yaw: Math.atan2(M[m + 8], M[m + 10]), s: Math.sqrt(M[m] * M[m] + M[m + 2] * M[m + 2]) || 1, seen: st, rotor: true };
            this.turbRecs.set(key, r);
            this.turbList.push(r);
            nt++;
          }
          // rotor still there?
          const ro = (D.offsets[ST.rotor] + i) * ST_MAT;
          r.rotor = i < D.counts[ST.rotor] && !(M[ro] === 0 && M[ro + 5] === 0 && M[ro + 10] === 0);
          r.seen = st;
        }
      }
    }
    for (let k = this.pylonList.length - 1; k >= 0; k--) {
      const r = this.pylonList[k];
      if (r.seen === st) continue;
      this.dropPylonProxy(r);
      this.pylonRecs.delete(r.key);
      this.pylonList[k] = this.pylonList[this.pylonList.length - 1];
      this.pylonList.pop();
    }
    for (let k = this.turbList.length - 1; k >= 0; k--) {
      const r = this.turbList[k];
      if (r.seen === st) continue;
      this.turbRecs.delete(r.key);
      this.turbList[k] = this.turbList[this.turbList.length - 1];
      this.turbList.pop();
    }
    this.stats.pylons = this.pylonList.length;
    this.stats.turbines = this.turbList.length + this.farmTurbines.length;
  }

  private makePylonProxy(r: PylonRec): void {
    const o = this.ctx.origin.offset;
    const ph = this.ctx.physics;
    try {
      _q.setFromAxisAngle(_up, r.yaw);
      const desc = RAPIER.ColliderDesc.cuboid(3, PYLON_H / 2, 3)
        .setTranslation(r.ax - o.x, r.ay + PYLON_H / 2, r.az - o.z)
        .setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w })
        .setCollisionGroups(groups(G.WORLD, G.ALL));
      r.col = ph.tag(ph.world.createCollider(desc), { kind: 'staticProp', material: 'metal', data: { power: 'pylon', key: r.key } });
    } catch (err) {
      r.col = null;
      reportError('[power] pylon proxy failed', err);
    }
  }

  private dropPylonProxy(r: PylonRec): void {
    if (!r.col) return;
    try {
      if (this.ctx.physics.world.colliders.contains(r.col.handle)) this.ctx.physics.removeCollider(r.col);
    } catch {
      /* gone with the world */
    }
    r.col = null;
  }

  // ─────────────────────────────── damage → pylons / farm turbines ───────────────────────────────

  private onDamage(input: Readonly<DamageInput>): void {
    const src = input.source ?? '';
    if (src === 'power.snap' || !input.position) return;
    const p = input.position;
    const r = Math.max(0.5, input.radius || 0);
    const kind = input.kind;
    const ks = (DAMAGE.kindScale as Record<string, number>)[kind] ?? 1;
    let base = input.damage ?? (input.impulse || 0) * ks;
    if (kind === 'impact') base *= POWER.impactMul;
    else if (kind === 'bullet') base *= 0.2;
    else if (kind === 'fire') base *= 0.1;
    if (!(base > 0)) return;
    const o = this.ctx.origin.offset;
    for (let k = 0; k < this.pylonList.length; k++) {
      const rec = this.pylonList[k];
      if (!rec.col) continue;
      if (p.y > rec.ay + PYLON_H + r + 4 || p.y < rec.ay - r - 6) continue;
      const dx = rec.ax - o.x - p.x, dz = rec.az - o.z - p.z;
      const d = Math.sqrt(dx * dx + dz * dz);
      if (d > r + 4) continue;
      const fall = input.falloff === 'none' ? 1 : Math.max(0.3, 1 - Math.max(0, d - 3) / r);
      rec.dmg += base * fall;
      if (rec.dmg < POWER.pylonHp) continue;
      let hx = 0, hz = 0;
      const v = input.velocity ?? input.dir;
      if (v && v.x * v.x + v.z * v.z > 0.01) {
        hx = v.x;
        hz = v.z;
      } else if (d > 0.2) {
        hx = dx;
        hz = dz;
      } else {
        hx = Math.sin(rec.yaw);
        hz = Math.cos(rec.yaw);
      }
      this.dropPylonProxy(rec);
      this.queuePylon(rec.cx, rec.cz, rec.i, rec.ax, rec.az, hx, hz, 0, 0, 0);
    }
    for (let k = 0; k < this.farmTurbines.length; k++) {
      const rec = this.farmTurbines[k];
      if (p.y > rec.ay + HUB_Y * rec.s + r + 30 * rec.s || p.y < rec.ay - (rec.pile ?? 0) - r - 6) continue;
      const dx = rec.ax - o.x - p.x, dz = rec.az - o.z - p.z;
      const d = Math.sqrt(dx * dx + dz * dz);
      if (d > r + 4 * rec.s) continue;
      const fall = input.falloff === 'none' ? 1 : Math.max(0.3, 1 - Math.max(0, d - 3) / r);
      rec.dmg = (rec.dmg ?? 0) + base * fall;
      if (rec.dmg < POWER.turbineHp) continue;
      const v = input.velocity ?? input.dir;
      const hx = v && v.x * v.x + v.z * v.z > 0.01 ? v.x : dx || 1;
      const hz = v && v.x * v.x + v.z * v.z > 0.01 ? v.z : dz;
      this.breakTurbine(rec, hx, hz, kind === 'explosion' && p.y < rec.ay + 25 ? 0 : 1, v ?? null);
    }
  }

  // ─────────────────────────────── turbines ───────────────────────────────

  /** The scatter breaks a turbine (blast, crash, plane part): we stage it. */
  private onScatterTurbine(b: ScatterBreak): boolean {
    try {
      const o = this.ctx.origin.offset;
      const ax = b.x + o.x, az = b.z + o.z;
      const cx = Math.floor(ax / CH), cz = Math.floor(az / CH);
      const D: ScatterData | null | undefined = this.ctx.terrain?.scatterChunk?.(cx, cz);
      if (!D) return false;
      const i = this.findInstance(D, ST.turbine, cx, cz, ax, az);
      if (i < 0) return false;
      const ref: TurbineRef = { src: 0, cx, cz, i, ax, ay: b.y, az, yaw: b.yaw, s: b.scale || 1 };
      let hx = b.pushX, hz = b.pushZ;
      if (hx * hx + hz * hz < 1e-6) {
        hx = Math.random() - 0.5;
        hz = Math.random() - 0.5;
      }
      this.hidden.add(keyStr(cx, cz, ST.turbine, i)); // the scatter hides the tower itself (we return true)
      this.stageTurbine(ref, hx, hz, b.kind === 'explosion' && b.d < 20 ? 0 : 1, null, false);
      return true;
    } catch (err) {
      reportError('[power] turbine break failed', err);
      return false;
    }
  }

  private findInstance(D: ScatterData, t: number, cx: number, cz: number, ax: number, az: number): number {
    const M = D.mats;
    const off: number = D.offsets[t];
    for (let i = 0; i < D.counts[t]; i++) {
      const m = (off + i) * ST_MAT;
      if (M[m] === 0 && M[m + 5] === 0 && M[m + 10] === 0) continue;
      if (Math.abs(cx * CH + M[m + 12] - ax) < 0.6 && Math.abs(cz * CH + M[m + 14] - az) < 0.6) return i;
    }
    return -1;
  }

  /** Break a turbine we know (scatter: through the scatter, so its interceptor stages it; farm: directly). */
  breakTurbine(ref: TurbineRef, hx: number, hz: number, seg: number, vel: THREE.Vector3 | null): boolean {
    if (ref.src === 0) {
      const T = this.ctx.terrain;
      if (!T?.breakScatterInstance) return false;
      _v.set(hx, 0, hz);
      return T.breakScatterInstance(ref.cx, ref.cz, ST.turbine, ref.i, 80, _v);
    }
    if (!this.farms?.hideTower(ref.cx, ref.i)) return false;
    this.stageTurbine(ref, hx, hz, seg, vel, true);
    return true;
  }

  /**
   * The wreck: rotor off (hidden) → blades fly; tower → D03 column (2 segments) folding at segment `seg` away from
   * (hx, hz); nacelle → a dynamic body. `towerHidden`: farm turbines were hidden by the caller (scatter: by the scatter).
   */
  private stageTurbine(ref: TurbineRef, hx: number, hz: number, seg: number, vel: THREE.Vector3 | null, _towerHidden: boolean): void {
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    const s = ref.s;
    const hl = Math.sqrt(hx * hx + hz * hz) || 1;
    const dx = hx / hl, dz = hz / hl;
    // rotor
    const rotor = this.hideRotor(ref);
    const bx = ref.ax - o.x, by = ref.ay, bz = ref.az - o.z;
    const fx = Math.sin(ref.yaw), fz = Math.cos(ref.yaw);
    const hub = _p.set(bx + fx * HUB_FWD * s, by + HUB_Y * s, bz + fz * HUB_FWD * s);
    if (rotor) this.flingBlades(ref, hub, dx, dz, vel);
    // nacelle
    this.spawnNacelle(ref, bx, by, bz, dx, dz);
    // tower rig (rest pose now: no gap; D03 next update)
    const rig = this.newRig(0, ref.yaw, s);
    rig.slots.push(this.towerLo.alloc((sl) => this.stealRig(rig, sl)), this.towerHi.alloc((sl) => this.stealRig(rig, sl)));
    rig.parts.push(this.towerLo, this.towerHi);
    const H = 60 * s;
    this.writeRig(rig, 0, _m2.makeTranslation(bx, by + H * 0.25, bz));
    this.writeRig(rig, 1, _m2.makeTranslation(bx, by + H * 0.75, bz));
    this.pendingTurb.push({ ref: { ...ref }, rig, dx, dz, seg });
    this.stats.turbinesDown++;
    try {
      ctx.fx.sparks(_v.copy(hub), _up, 2);
      ctx.fx.dust(_v.set(bx, by + 2, bz), 1.5, 0xd8d4cc);
    } catch {
      /* fx optional */
    }
    this.sound.groan(_v.set(bx, by + H * 0.5, bz), 1.3);
    this.event(bx, by + H * 0.5, bz);
  }

  private hideRotor(ref: TurbineRef): boolean {
    if (ref.src === 1) return !!this.farms?.hideRotor(ref.cx, ref.i);
    const ok = !!this.ctx.terrain?.scatterHide?.(ref.cx, ref.cz, ST.rotor, ref.i);
    if (ok) this.hidden.add(keyStr(ref.cx, ref.cz, ST.rotor, ref.i));
    return ok;
  }

  /** A jet through the rotor disc: the rotor shears off (the tower stays). */
  clipRotor(ref: TurbineRef, vel: THREE.Vector3): boolean {
    if (!this.hideRotor(ref)) return false;
    const o = this.ctx.origin.offset;
    const s = ref.s;
    const fx = Math.sin(ref.yaw), fz = Math.cos(ref.yaw);
    const hub = _p.set(ref.ax - o.x + fx * HUB_FWD * s, ref.ay + HUB_Y * s, ref.az - o.z + fz * HUB_FWD * s);
    const sp = vel.length() || 1;
    this.flingBlades(ref, hub, vel.x / sp, vel.z / sp, vel);
    this.stats.rotorsOff++;
    try {
      this.ctx.fx.explosionEx?.({ position: _v.copy(hub), radius: 5 * s, kind: 'impact', light: true });
      this.ctx.fx.sparks(_v.copy(hub), _up, 3);
      this.ctx.events.emit('vibrate', { pattern: [40, 30, 90] });
    } catch {
      /* fx optional */
    }
    this.ctx.events.emit('toast', { text: '🌀 Rotor sheared off!', ms: 1600 });
    this.event(hub.x, hub.y, hub.z);
    return true;
  }

  private flingBlades(ref: TurbineRef, hub: THREE.Vector3, dx: number, dz: number, vel: THREE.Vector3 | null): void {
    const s = ref.s;
    const fx = Math.sin(ref.yaw), fz = Math.cos(ref.yaw);
    const rx = Math.cos(ref.yaw), rz = -Math.sin(ref.yaw); // rotor plane right (local +X)
    const L = BLADE_L * s;
    const w = POWER.omega;
    const low = this.ctx.quality.level === 'low';
    const phase = this.time * w;
    const iv = vel ? 1 : 0;
    const ivx = vel ? vel.x : 0, ivy = vel ? vel.y : 0, ivz = vel ? vel.z : 0;
    for (let k = 0; k < 3; k++) {
      const th = phase + (k * Math.PI * 2) / 3;
      const c = Math.cos(th), sn = Math.sin(th);
      // radial direction in the rotor plane (right · cos + up · sin)
      const ux = rx * c, uy = sn, uz = rz * c;
      _v.set(ux, uy, uz);
      _v2.set(fx, 0, fz).cross(_v); // tangential (ω along +forward)
      const r = L / 2 + 1;
      const px = hub.x + ux * r, py = hub.y + uy * r, pz = hub.z + uz * r;
      let speed = w * r * POWER.bladeBoost;
      const vx0 = _v2.x * speed + ux * POWER.bladeOut + dx * 8 + iv * ivx * 0.25;
      const vy0 = _v2.y * speed + uy * POWER.bladeOut + POWER.bladeUp + iv * ivy * 0.15;
      const vz0 = _v2.z * speed + uz * POWER.bladeOut + dz * 8 + iv * ivz * 0.25;
      let vx = vx0, vy = vy0, vz = vz0;
      const vl = Math.sqrt(vx * vx + vy * vy + vz * vz);
      if (low && vl > POWER.lowSpeedCap) {
        const k2 = POWER.lowSpeedCap / vl;
        vx *= k2;
        vy *= k2;
        vz *= k2;
      }
      speed = vl;
      // orientation: local X = radial, local Z = forward, Y = Z × X
      _v3.set(fx, 0, fz).cross(_v).normalize();
      _m.makeBasis(_v, _v3, _s.set(fx, 0, fz));
      _q.setFromRotationMatrix(_m);
      this.spawnFlyer(true, s, px, py, pz, _q, 0.5 * L, 1.2 * s, 0.4 * s, POWER.bladeMass, vx, vy, vz, fx * w * 2.2, (Math.random() - 0.5) * 0.6, fz * w * 2.2, !low);
    }
    this.sound.whoosh(hub);
  }

  private spawnNacelle(ref: TurbineRef, bx: number, by: number, bz: number, dx: number, dz: number): void {
    const s = ref.s;
    const fx = Math.sin(ref.yaw), fz = Math.cos(ref.yaw);
    _q.setFromAxisAngle(_up, ref.yaw);
    this.spawnFlyer(false, s, bx + fx * 0.9 * s, by + 61 * s, bz + fz * 0.9 * s, _q, 1.3 * s, 1.55 * s, 3.5 * s, 45000, dx * 9, 3, dz * 9, (Math.random() - 0.5) * 0.8, (Math.random() - 0.5) * 0.4, (Math.random() - 0.5) * 0.8, false);
  }

  private spawnFlyer(blade: boolean, s: number, x: number, y: number, z: number, q: THREE.Quaternion, hx: number, hy: number, hz: number, mass: number,
    vx: number, vy: number, vz: number, wx: number, wy: number, wz: number, ccd: boolean): void {
    const ctx = this.ctx;
    // body cap: the oldest flyer with a body settles at once
    let bodies = 0;
    for (const f of this.flyers) if (f.body) bodies++;
    if (bodies >= POWER.maxBodies) {
      for (const f of this.flyers)
        if (f.body) {
          this.settle(f);
          break;
        }
    }
    const mesh = blade ? this.blades : this.nacelles;
    const fl: Flyer = { body: null, mesh, slot: -1, blade, s, age: 0, still: 0, cutT: 0, whoosh: 0.4 + Math.random() * 0.5 };
    fl.slot = mesh.alloc(() => this.dropFlyer(fl, false));
    try {
      const w = ctx.physics.world;
      const body = w.createRigidBody(
        RAPIER.RigidBodyDesc.dynamic()
          .setTranslation(x, y, z)
          .setRotation({ x: q.x, y: q.y, z: q.z, w: q.w })
          .setLinvel(vx, vy, vz)
          .setAngvel({ x: wx, y: wy, z: wz })
          .setLinearDamping(0.05)
          .setAngularDamping(blade ? 0.15 : 0.4)
          .setCcdEnabled(ccd),
      );
      const col = w.createCollider(
        RAPIER.ColliderDesc.cuboid(hx, hy, hz).setMass(mass).setFriction(0.7).setRestitution(0.1)
          .setCollisionGroups(groups(G.DEBRIS, G.WORLD | G.PROP | G.PARKED | G.PLAYER | G.NPC | G.PLANE)),
        body,
      );
      ctx.physics.tag(col, { kind: 'debris', material: 'metal' });
      ctx.physicsBudget.track(body, { owner: 'power', priority: 3, onRemove: () => this.dropFlyer(fl, true) });
      fl.body = body;
    } catch (err) {
      reportError('[power] flyer spawn failed', err);
    }
    _m.compose(_v.set(x, y, z), q, _s.set(s, s, s));
    mesh.set(fl.slot, _m);
    this.flyers.push(fl);
  }

  /** The flyer goes for good (its body too). `releaseSlot`: false when alloc() is stealing the slot. */
  private dropFlyer(f: Flyer, releaseSlot: boolean): void {
    this.settle(f);
    const k = this.flyers.indexOf(f);
    if (k >= 0) this.flyers.splice(k, 1);
    if (releaseSlot) f.mesh.release(f.slot);
  }

  /** At rest: the body goes, the part stays where it lies. */
  private settle(f: Flyer): void {
    if (!f.body) return;
    const b = f.body;
    f.body = null;
    try {
      if (this.ctx.physics.world.bodies.contains(b.handle)) this.ctx.physics.removeBody(b);
    } catch {
      /* removed */
    }
  }

  private updateFlyers(dt: number): void {
    const ctx = this.ctx;
    let bodies = 0;
    for (let k = this.flyers.length - 1; k >= 0; k--) {
      const f = this.flyers[k];
      const b = f.body;
      if (!b) continue;
      if (!ctx.physics.world.bodies.contains(b.handle)) {
        f.body = null;
        continue;
      }
      bodies++;
      f.age += dt;
      const t = b.translation(_tr as never) as typeof _tr;
      const r = b.rotation(_rot as never) as typeof _rot;
      _v.set(t.x, t.y, t.z);
      _q.set(r.x, r.y, r.z, r.w);
      _m.compose(_v, _q, _s.set(f.s, f.s, f.s));
      f.mesh.set(f.slot, _m);
      const lv = b.linvel(_lv as never) as typeof _lv;
      const sp2 = lv.x * lv.x + lv.y * lv.y + lv.z * lv.z;
      if (sp2 < 0.5 && f.age > 1) f.still += dt;
      else f.still = 0;
      if (f.still > POWER.settleS || f.age > POWER.bodyLife || t.y < -200) {
        this.settle(f);
        continue;
      }
      if (f.blade && sp2 > POWER.bladeCutSpeed * POWER.bladeCutSpeed) {
        f.cutT -= dt;
        f.whoosh -= dt;
        if (f.whoosh <= 0) {
          f.whoosh = 0.5 + Math.random() * 0.4;
          this.sound.whoosh(_v);
        }
        if (f.cutT <= 0 && ctx.damage) {
          f.cutT = POWER.bladeTick;
          const sp = Math.sqrt(sp2);
          try {
            ctx.damage.apply({
              position: _apP.set(t.x, t.y, t.z), radius: POWER.bladeCutR * f.s, impulse: sp * Math.sqrt(POWER.bladeMass / 1000), kind: 'impact', source: 'power.blade',
              velocity: _apV.set(lv.x, lv.y, lv.z), falloff: 'linear', noDedupe: true,
            });
          } catch (err) {
            reportError('[power] blade cut failed', err);
          }
        }
      }
    }
    this.stats.bodies = bodies;
  }

  // ─────────────────────────────── rigs (D03 visuals) ───────────────────────────────

  private newRig(kind: 0 | 1, yaw: number, s: number): Rig {
    const rig: Rig = { kind, slots: [], parts: [], handle: null, yaw, s, dead: false };
    this.rigs.push(rig);
    return rig;
  }

  private writeRig(rig: Rig, i: number, m: THREE.Matrix4 | null): void {
    if (rig.dead || i >= rig.slots.length) return;
    const part = rig.parts[i];
    if (!m) {
      part.hide(rig.slots[i]);
      return;
    }
    _q2.setFromAxisAngle(_up, rig.yaw);
    _m.compose(_v3.set(0, 0, 0), _q2, _s.set(rig.s, rig.s, rig.s));
    part.set(rig.slots[i], _m.premultiply(m));
  }

  /** A rig slot was taken by a newer wreck: the whole rig goes. */
  private stealRig(rig: Rig, slot: number): void {
    if (rig.dead) return;
    rig.dead = true;
    for (let k = 0; k < rig.slots.length; k++) if (rig.slots[k] !== slot) rig.parts[k].release(rig.slots[k]);
    try {
      rig.handle?.unregister();
    } catch {
      /* D03 gone */
    }
    rig.handle = null;
    const k = this.rigs.indexOf(rig);
    if (k >= 0) this.rigs.splice(k, 1);
  }

  private registerTurbine(pt: PendingTurbine): void {
    const ctx = this.ctx;
    const rig = pt.rig;
    if (rig.dead) return;
    const o = ctx.origin.offset;
    const s = pt.ref.s;
    const C = ctx.collapse;
    const base = new THREE.Vector3(pt.ref.ax - o.x, pt.ref.ay, pt.ref.az - o.z);
    if (!C) {
      this.fallbackTopple(rig, base, 60 * s, pt.dx, pt.dz, pt.seg);
      return;
    }
    try {
      const h = C.column({
        base, height: 60 * s, radius: 2.1 * s, topRadius: 1.1 * s, segments: 2, material: 'metal', massPerM: 5000 * s,
        name: 'wind turbine', kind: 'tower', mode: 'auto', color: 0xf4f6f8,
        write: (i, m) => this.writeRig(rig, i, m),
        onLand: (p, e) => this.landed(p, e),
      });
      rig.handle = h;
      h.topple?.(_v.set(pt.dx, 0, pt.dz), { segment: pt.seg, omega0: 0.15 });
    } catch (err) {
      reportError('[power] turbine column failed', err);
      this.fallbackTopple(rig, base, 60 * s, pt.dx, pt.dz, pt.seg);
    }
  }

  /** No D03: the falling part is laid down at once (flat, away from the hit). */
  private fallbackTopple(rig: Rig, base: THREE.Vector3, H: number, dx: number, dz: number, seg: number): void {
    // the falling part lies flat from the base, away from the hit (the standing part below stays)
    const n = rig.slots.length;
    const hs = H / n;
    const ax = _v2.set(dz, 0, -dx).normalize();
    _q.setFromAxisAngle(ax, Math.PI / 2 - 0.08);
    for (let i = seg; i < n; i++) {
      _v.set(0, (i - seg + 0.5) * hs + (seg > 0 ? 3 : 0), 0).applyQuaternion(_q);
      _m2.compose(_p.set(base.x + _v.x, base.y + 1 + _v.y, base.z + _v.z), _q, _s.set(1, 1, 1));
      this.writeRig(rig, i, _m2);
    }
  }

  private landed(p: THREE.Vector3, energy: number): void {
    this.sound.thud(p, Math.min(1.2, 0.4 + Math.sqrt(Math.max(0, energy)) * 0.1));
    try {
      if (p.y < 1.5) this.ctx.fx.splash?.({ position: _v.set(p.x, 0.2, p.z), velocity: _v2.set(0, -25, 0), size: 18 });
      else this.ctx.fx.dust(p, 2.2, 0xcfc6b4);
    } catch {
      /* fx optional */
    }
    this.event(p.x, p.y, p.z);
  }

  // ─────────────────────────────── pylons + domino ───────────────────────────────

  /** Queue a pylon fall (`t` s from now): (dx, dz) = the way it goes, depth = pylons away from the first. */
  queuePylon(cx: number, cz: number, i: number, ax: number, az: number, dx: number, dz: number, t: number, depth: number, chain: number, p = POWER.dominoP): void {
    for (const q of this.pending) if (q.cx === cx && q.cz === cz && q.i === i) return;
    if (!chain) {
      chain = this.nextChain++;
      this.stats.chains++;
    }
    this.pending.push({ t, cx, cz, i, ax, az, dx, dz, depth, chain, p });
  }

  private fallPylon(q: PendingBreak): void {
    const ctx = this.ctx;
    const T = ctx.terrain;
    const D: ScatterData | null | undefined = T?.scatterChunk?.(q.cx, q.cz);
    if (!T || !D || q.i >= D.counts[ST.pylon]) return;
    const M = D.mats;
    const m = (D.offsets[ST.pylon] + q.i) * ST_MAT;
    if (M[m] === 0 && M[m + 5] === 0 && M[m + 10] === 0) return; // already down
    const ax = q.cx * CH + M[m + 12], az = q.cz * CH + M[m + 14];
    if (Math.abs(ax - q.ax) > 0.6 || Math.abs(az - q.az) > 0.6) return; // regenerated
    const ay = M[m + 13];
    const yaw = Math.atan2(M[m + 8], M[m + 10]);
    if (!T.scatterHide?.(q.cx, q.cz, ST.pylon, q.i)) return;
    this.hidden.add(keyStr(q.cx, q.cz, ST.pylon, q.i));
    const rec = this.pylonRecs.get(ik(q.cx, q.cz, ST.pylon, q.i));
    if (rec) this.dropPylonProxy(rec);
    this.stats.pylonsDown++;
    const cnt = (this.chainCount.get(q.chain) ?? 0) + 1;
    this.chainCount.set(q.chain, cnt);
    if (cnt > this.stats.maxDomino) this.stats.maxDomino = cnt;
    const o = ctx.origin.offset;
    const bx = ax - o.x, bz = az - o.z;
    const hl = Math.sqrt(q.dx * q.dx + q.dz * q.dz) || 1;
    const dx = q.dx / hl, dz = q.dz / hl;
    // rig: the scatter's pylon, toppling through D03
    const rig = this.newRig(1, yaw, 1);
    rig.slots.push(this.pylons.alloc((sl) => this.stealRig(rig, sl)));
    rig.parts.push(this.pylons);
    const base = new THREE.Vector3(bx, ay - 0.3, bz);
    this.writeRig(rig, 0, _m2.makeTranslation(bx, base.y + PYLON_H / 2, bz));
    const C = ctx.collapse;
    if (C) {
      try {
        const h = C.column({
          base, height: PYLON_H, radius: 2.6, topRadius: 0.8, segments: 1, material: 'metal', massPerM: 1000,
          name: 'power pylon', kind: 'pylon', mode: 'auto', color: 0x9aa0a8,
          write: (i, mm) => this.writeRig(rig, i, mm),
          onLand: (p, e) => this.landed(p, e),
        });
        rig.handle = h;
        h.topple?.(_v.set(dx, 0, dz), { omega0: 0.25 });
      } catch (err) {
        reportError('[power] pylon column failed', err);
        this.fallbackTopple(rig, base, PYLON_H, dx, dz, 0);
      }
    } else this.fallbackTopple(rig, base, PYLON_H, dx, dz, 0);
    this.sound.groan(_v.set(bx, ay + 15, bz), 1);
    this.event(bx, ay + 15, bz);
    // the ropes pinned to this pylon let go
    this.ropes.releaseNear(bx, bz, 16);
    // cables: snap, whip, drag the neighbours
    this.snapCables(q, ax, ay, az, dx, dz);
    // the first pylon of a line takes the town with it
    if (!this.chainTown.has(q.chain)) this.chainTown.set(q.chain, this.cutTown(ax, az));
  }

  /** Every cable span touching the fallen pylon at (ax, az): hidden, a rope, an arc flash, the next pylon pulled. */
  private snapCables(q: PendingBreak, ax: number, ay: number, az: number, dx: number, dz: number): void {
    const ctx = this.ctx;
    const T = ctx.terrain!;
    const o = ctx.origin.offset;
    const reach = 420;
    const c0 = Math.floor((ax - reach) / CH), c1 = Math.floor((ax + reach) / CH);
    const r0 = Math.floor((az - reach) / CH), r1 = Math.floor((az + reach) / CH);
    let snaps = 0;
    for (let cz = r0; cz <= r1; cz++) {
      for (let cx = c0; cx <= c1; cx++) {
        const D: ScatterData | null | undefined = T.scatterChunk!(cx, cz);
        if (!D) continue;
        const M = D.mats;
        const off: number = D.offsets[ST.cable];
        for (let i = 0; i < D.counts[ST.cable]; i++) {
          const m = (off + i) * ST_MAT;
          if (M[m] === 0 && M[m + 5] === 0 && M[m + 10] === 0) continue;
          const sx = cx * CH + M[m + 12], sz = cz * CH + M[m + 14];
          const ex = sx + M[m], ez = sz + M[m + 2];
          let ox: number, oz: number, oy: number, fy: number;
          if (Math.abs(sx - ax) < 1 && Math.abs(sz - az) < 1) {
            ox = ex;
            oz = ez;
            fy = M[m + 13];
            oy = M[m + 13] + M[m + 1];
          } else if (Math.abs(ex - ax) < 1 && Math.abs(ez - az) < 1) {
            ox = sx;
            oz = sz;
            oy = M[m + 13];
            fy = M[m + 13] + M[m + 1];
          } else continue;
          if (!T.scatterHide!(cx, cz, ST.cable, i)) continue;
          this.hidden.add(keyStr(cx, cz, ST.cable, i));
          snaps++;
          // the other end: still standing?
          const other = this.pylonAt(ox, oz);
          const lx = ox - o.x, lz = oz - o.z;
          const fx = ax - o.x, fz = az - o.z;
          this.ropes.add(lx, oy, lz, fx, fy, fz, !!other, false, dx * 18, dz * 18);
          // arc flash at both ends
          this.arc(fx, fy, fz, 1);
          this.arc(lx, oy, lz, 0.7);
          // the pull: the neighbour goes toward the fallen one
          if (other && q.depth < POWER.dominoReach && Math.random() < q.p) {
            const delay = POWER.dominoMin + Math.random() * (POWER.dominoMax - POWER.dominoMin);
            this.queuePylon(other.cx, other.cz, other.i, ox, oz, ax - ox, az - oz, delay, q.depth + 1, q.chain, q.p);
          }
        }
      }
    }
    void ay;
    if (snaps && q.depth === 0) this.ctx.events.emit('toast', { text: '⚡ Power line down!', ms: 1800 });
  }

  /** The standing pylon instance at an ABSOLUTE point (null if none / not loaded). */
  private pylonAt(ax: number, az: number): { cx: number; cz: number; i: number } | null {
    const cx = Math.floor(ax / CH), cz = Math.floor(az / CH);
    const D: ScatterData | null | undefined = this.ctx.terrain?.scatterChunk?.(cx, cz);
    if (!D) return null;
    const i = this.findInstance(D, ST.pylon, cx, cz, ax, az);
    return i >= 0 ? { cx, cz, i } : null;
  }

  private arc(x: number, y: number, z: number, k: number): void {
    const ctx = this.ctx;
    _v.set(x, y, z);
    try {
      ctx.fx.sparks(_v, _up, 2.5 * k);
      ctx.fx.flash?.(x, y, z, 9 * k, 7, 140);
    } catch {
      /* fx optional */
    }
    this.sound.zap(_v, k);
    try {
      ctx.damage?.apply({ position: _arcP.set(x, y, z), radius: POWER.snapR, impulse: POWER.snapImpulse * k, kind: 'electric', source: 'power.snap', noDedupe: true });
      // the arc reaches the ground under it too (people, cars)
      let gy = y - PYLON_ATTACH;
      try {
        gy = ctx.world.groundHeightAt(x, z);
      } catch {
        /* no ground */
      }
      if (y - gy > POWER.snapR) ctx.damage?.apply({ position: _arcP.set(x, gy + 1, z), radius: POWER.snapR, impulse: POWER.snapImpulse * k * 0.6, kind: 'electric', source: 'power.snap', noDedupe: true });
    } catch (err) {
      reportError('[power] arc damage failed', err);
    }
  }

  /** The nearest loaded town within townReach of a fallen pylon loses its mains. */
  private cutTown(ax: number, az: number): string | null {
    const towns = this.ctx.features.towns;
    if (!towns?.cutPower) return null;
    let best: { key: string; d: number } | null = null;
    for (const t of towns.nearest()) {
      const d = Math.sqrt((t.L.cx - ax) ** 2 + (t.L.cz - az) ** 2);
      if (d < POWER.townReach && (!best || d < best.d)) best = { key: t.key, d };
    }
    if (!best) return null;
    towns.cutPower(best.key, true, ax, az);
    return best.key;
  }

  // ─────────────────────────────── commands ───────────────────────────────

  /** Nearest standing pylon (scatter data, ≤ 2.5 km of the focus): ABSOLUTE + instance. */
  nearestPylon(maxR = 2500): { cx: number; cz: number; i: number; ax: number; ay: number; az: number; d: number } | null {
    const T = this.ctx.terrain;
    if (!T?.scatterChunk) return null;
    const o = this.ctx.origin.offset;
    const fx = this.focus.x + o.x, fz = this.focus.z + o.z;
    let best: { cx: number; cz: number; i: number; ax: number; ay: number; az: number; d: number } | null = null;
    const c0 = Math.floor((fx - maxR) / CH), c1 = Math.floor((fx + maxR) / CH);
    const r0 = Math.floor((fz - maxR) / CH), r1 = Math.floor((fz + maxR) / CH);
    for (let cz = r0; cz <= r1; cz++)
      for (let cx = c0; cx <= c1; cx++) {
        const D: ScatterData | null | undefined = T.scatterChunk(cx, cz);
        if (!D) continue;
        const M = D.mats;
        const off: number = D.offsets[ST.pylon];
        for (let i = 0; i < D.counts[ST.pylon]; i++) {
          const m = (off + i) * ST_MAT;
          if (M[m] === 0 && M[m + 5] === 0 && M[m + 10] === 0) continue;
          const ax = cx * CH + M[m + 12], az = cz * CH + M[m + 14];
          const d = Math.sqrt((ax - fx) ** 2 + (az - fz) ** 2);
          if (d < maxR && (!best || d < best.d)) best = { cx, cz, i, ax, ay: M[m + 13], az, d };
        }
      }
    return best;
  }

  /** Nearest standing turbine (scatter ≤ 2.5 km, or a farm turbine near the focus). */
  nearestTurbine(maxR = 2500): (TurbineRef & { d: number }) | null {
    const T = this.ctx.terrain;
    const o = this.ctx.origin.offset;
    const fx = this.focus.x + o.x, fz = this.focus.z + o.z;
    let best: (TurbineRef & { d: number }) | null = null;
    for (const r of this.farmTurbines) {
      const d = Math.sqrt((r.ax - fx) ** 2 + (r.az - fz) ** 2);
      if (!best || d < best.d) best = { ...r, d };
    }
    if (T?.scatterChunk) {
      const c0 = Math.floor((fx - maxR) / CH), c1 = Math.floor((fx + maxR) / CH);
      const r0 = Math.floor((fz - maxR) / CH), r1 = Math.floor((fz + maxR) / CH);
      for (let cz = r0; cz <= r1; cz++)
        for (let cx = c0; cx <= c1; cx++) {
          const D: ScatterData | null | undefined = T.scatterChunk(cx, cz);
          if (!D) continue;
          const M = D.mats;
          const off: number = D.offsets[ST.turbine];
          for (let i = 0; i < D.counts[ST.turbine]; i++) {
            const m = (off + i) * ST_MAT;
            if (M[m] === 0 && M[m + 5] === 0 && M[m + 10] === 0) continue;
            const ax = cx * CH + M[m + 12], az = cz * CH + M[m + 14];
            const d = Math.sqrt((ax - fx) ** 2 + (az - fz) ** 2);
            if (d < maxR && (!best || d < best.d))
              best = { src: 0, cx, cz, i, ax, ay: M[m + 13], az, yaw: Math.atan2(M[m + 8], M[m + 10]), s: Math.sqrt(M[m] * M[m] + M[m + 2] * M[m + 2]) || 1, d };
          }
        }
    }
    return best;
  }

  breakPylonCmd(): string {
    const p = this.nearestPylon();
    if (!p) return 'error: no power line within 2.5 km (power go line)';
    const o = this.ctx.origin.offset;
    let dx = p.ax - (this.focus.x + o.x), dz = p.az - (this.focus.z + o.z);
    if (dx * dx + dz * dz < 1) {
      dx = 1;
      dz = 0;
    }
    this.queuePylon(p.cx, p.cz, p.i, p.ax, p.az, dx, dz, 0, 0, 0, Math.max(POWER.dominoP, 0.9));
    this.lastEvent.set(p.ax - o.x, p.ay + 15, p.az - o.z);
    this.lastEventT = this.time;
    return `⚡ pylon at ${Math.round(p.d)} m goes over: watch the line fall (power watch)`;
  }

  breakTurbineCmd(): string {
    const t = this.nearestTurbine();
    if (!t) return 'error: no wind turbine within 2.5 km (power go farm)';
    const o = this.ctx.origin.offset;
    const dx = t.ax - (this.focus.x + o.x), dz = t.az - (this.focus.z + o.z);
    const ok = this.breakTurbine(t, dx || 1, dz, 1, null);
    return ok ? `🌀 turbine at ${Math.round(t.d)} m folds, its blades fly` : 'error: that turbine would not break';
  }

  clipCmd(): string {
    const t = this.nearestTurbine();
    if (!t) return 'error: no wind turbine within 2.5 km';
    _vel.set(-Math.cos(t.yaw) * 60, 0, Math.sin(t.yaw) * 60);
    return this.clipRotor(t, _vel) ? '🌀 rotor sheared off' : 'error: its rotor is already gone';
  }

  watch(seconds = 16): string {
    this.watchT = seconds;
    this.camInit = false;
    this.ctx.cameraRig.setOverride?.(this.watchCam);
    return `🎥 following the collapse for ${seconds} s (C cancels)`;
  }

  private watchPose(dt: number, out: CameraOverridePose): boolean {
    this.watchT -= dt;
    if (this.watchT <= 0) return false;
    const e = this.lastEvent;
    // beside the line, looking at the newest fall, 140 m out and 45 m up
    const cam = this.ctx.engine.camera.position;
    if (!this.camInit) {
      this.camLook.copy(e);
      _v.subVectors(cam, e).setY(0);
      if (_v.lengthSq() < 1) _v.set(1, 0, 0);
      _v.normalize().multiplyScalar(140);
      this.camPos.set(e.x + _v.x, e.y + 45, e.z + _v.z);
      this.camInit = true;
    }
    const k = 1 - Math.exp(-dt * 1.6);
    this.camLook.lerp(e, k);
    _v.subVectors(this.camPos, this.camLook).setY(0);
    if (_v.lengthSq() < 1) _v.set(1, 0, 0);
    _v.normalize().multiplyScalar(140);
    let ty = this.camLook.y + 45;
    try {
      ty = Math.max(ty, this.ctx.world.groundHeightAt(this.camLook.x + _v.x, this.camLook.z + _v.z) + 8);
    } catch {
      /* no ground */
    }
    this.camPos.x += (this.camLook.x + _v.x - this.camPos.x) * k;
    this.camPos.y += (ty - this.camPos.y) * k;
    this.camPos.z += (this.camLook.z + _v.z - this.camPos.z) * k;
    out.pos.copy(this.camPos);
    _m.lookAt(this.camPos, this.camLook, _up);
    out.quat.setFromRotationMatrix(_m);
    out.fov = 55;
    return true;
  }

  private event(x: number, y: number, z: number): void {
    this.lastEvent.set(x, y, z);
    this.lastEventT = this.time;
  }

  /** Wreck bodies / rigs go (cleanup). Hidden scatter stays hidden. */
  clearWrecks(): void {
    for (const f of this.flyers) this.settle(f);
    this.flyers.length = 0;
    for (const rig of [...this.rigs]) {
      rig.dead = true;
      try {
        rig.handle?.unregister();
      } catch {
        /* D03 gone */
      }
    }
    this.rigs.length = 0;
    this.pendingTurb.length = 0;
    for (const p of [this.towerLo, this.towerHi, this.nacelles, this.blades, this.pylons]) p.releaseAll();
    this.ropes.clear();
  }

  /** `power reset`: wrecks go, hidden turbines / pylons / cables / rotors come back, towns get their mains back. */
  reset(scatterToo = true): number {
    const n = this.hidden.size;
    this.pending.length = 0;
    this.clearWrecks();
    if (scatterToo && this.hidden.size) this.ctx.terrain?.scatterUnhide?.([...this.hidden]);
    this.hidden.clear();
    const towns = this.ctx.features.towns;
    for (const key of towns?.cutKeys?.() ?? []) towns?.cutPower?.(key, false);
    this.chainTown.clear();
    this.chainCount.clear();
    for (const r of this.pylonList) r.dmg = 0;
    this.stats.pylonsDown = 0;
    this.stats.turbinesDown = 0;
    this.stats.rotorsOff = 0;
    this.stats.maxDomino = 0;
    this.resetFarms?.();
    return n;
  }

  /** Slice C: wind farms restore their own instances. */
  resetFarms: (() => void) | null = null;

  townsDark(): string[] {
    return this.ctx.features.towns?.cutKeys?.() ?? [];
  }

  // ─────────────────────────────── frame ───────────────────────────────

  update(dt: number): void {
    if (!this.inited) return;
    const ctx = this.ctx;
    this.time += dt;
    // focus + its motion (rotor-disc test)
    const f = ctx.control?.active?.focus ?? ctx.vehicle?.state?.position ?? null;
    if (f) {
      if (!this.haveFocus) {
        this.prevFocus.copy(f);
        this.haveFocus = true;
      } else this.prevFocus.copy(this.focus);
      this.focus.copy(f);
    }
    this.windFarms?.update(dt);
    this.scanT -= dt;
    if (this.scanT <= 0) {
      this.scanT = POWER.scanEvery;
      if (this.perfScan < 0) this.perfScan = ctx.perf.id('power.scan');
      ctx.perf.begin(this.perfScan);
      try {
        this.scan();
      } finally {
        ctx.perf.end(this.perfScan);
      }
    }
    if (f && dt > 0) this.rotorTest(dt);
    // queued breaks
    for (let k = this.pending.length - 1; k >= 0; k--) {
      const q = this.pending[k];
      q.t -= dt;
      if (q.t > 0) continue;
      this.pending.splice(k, 1);
      try {
        this.fallPylon(q);
      } catch (err) {
        reportError('[power] pylon fall failed', err);
      }
    }
    while (this.pendingTurb.length) this.registerTurbine(this.pendingTurb.shift()!);
    this.updateFlyers(dt);
    this.ropes.update(dt);
    this.stats.ropes = this.ropes.active;
    this.stats.townsDark = this.townsDark().length;
    for (const p of [this.towerLo, this.towerHi, this.nacelles, this.blades, this.pylons]) p.flush();
  }

  private perfScan = -1;

  /** A fast focus crossing a rotor disc this frame shears the rotor off. */
  private rotorTest(dt: number): void {
    const a = this.prevFocus, b = this.focus;
    const vx = (b.x - a.x) / dt, vy = (b.y - a.y) / dt, vz = (b.z - a.z) / dt;
    const sp2 = vx * vx + vy * vy + vz * vz;
    if (sp2 < POWER.clipSpeed * POWER.clipSpeed || sp2 > 600 * 600) return;
    const o = this.ctx.origin.offset;
    const test = (r: TurbRec): boolean => {
      if (!r.rotor) return false;
      const s = r.s;
      const fx = Math.sin(r.yaw), fz = Math.cos(r.yaw);
      const hx = r.ax - o.x + fx * HUB_FWD * s, hy = r.ay + HUB_Y * s, hz = r.az - o.z + fz * HUB_FWD * s;
      const R = BLADE_L * s + 6;
      if (Math.abs(b.y - hy) > R + 10) return false;
      if ((b.x - hx) * (b.x - hx) + (b.z - hz) * (b.z - hz) > (R + 60) * (R + 60)) return false;
      const d0 = (a.x - hx) * fx + (a.z - hz) * fz;
      const d1 = (b.x - hx) * fx + (b.z - hz) * fz;
      if (Math.abs(d1) > 5 && d0 * d1 > 0) return false;
      const t = Math.abs(d0 - d1) > 1e-4 ? Math.max(0, Math.min(1, d0 / (d0 - d1))) : 1;
      const px = a.x + (b.x - a.x) * t - hx, py = a.y + (b.y - a.y) * t - hy, pz = a.z + (b.z - a.z) * t - hz;
      const dn = px * fx + pz * fz;
      const rx = px - fx * dn, rz = pz - fz * dn;
      if (rx * rx + py * py + rz * rz > R * R) return false;
      _vel.set(vx, vy, vz);
      r.rotor = false;
      return this.clipRotor(r, _vel);
    };
    for (const r of this.turbList) if (test(r)) return;
    for (const r of this.farmTurbines) if (test(r)) return;
  }

  dispose(): void {
    for (const off of this.offs) off();
    this.offs.length = 0;
    try {
      this.ctx.terrain?.scatterIntercept?.('turbine', null);
    } catch {
      /* terrain gone */
    }
    if (this.ctx.cameraRig.override === this.watchCam) this.ctx.cameraRig.setOverride?.(null, 0);
    this.clearWrecks();
    for (const r of this.pylonList) this.dropPylonProxy(r);
    this.pylonList.length = 0;
    this.pylonRecs.clear();
    this.turbList.length = 0;
    this.turbRecs.clear();
    if (!this.inited) return;
    for (const p of [this.towerLo, this.towerHi, this.nacelles, this.blades, this.pylons]) p.dispose();
    this.ropes.dispose();
    this.windFarms?.dispose();
    this.windFarms = null;
    this.farms = null;
  }
}
