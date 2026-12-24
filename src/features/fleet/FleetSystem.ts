import * as THREE from 'three';
import type { CarVisual, FireHandle, GameContext, TrailHandle } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import type { Pose } from '../../world/types';
import { G, groups } from '../../core/Physics';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { activeCap, FLEET, lod0Distance } from './config';
import { STARTER_DEFS } from './defs';
import { BIG_DEFS } from './defs/big';
import { CAR_DEFS } from './defs/cars';
import { SERVICE_DEFS } from './defs/service';
import { FleetParts } from './FleetParts';
import { FleetDamage } from './damage/FleetDamage';
import type { DamageHit } from '../damage/types';
import { FleetVehicle, type FleetHost } from './FleetVehicle';
import { GenVisual } from './GenVisual';
import { defInfo, FleetRenderer, type DefBatch, type DefInfo } from './render/FleetRenderer';
import { LIGHT, QUIRK, type FleetBatch, type FleetSpawnOpts, type FleetVehicleHandle, type IFleet, type SpecialHook, type VehicleDef } from './types';
import { finishCode, packDent } from './render/FleetMaterial';
import { FleetSpecials } from './special';
import { len3 } from '../../core/math';
import { leakWatch } from '../../core/leakWatch';
import { blankHandoff } from '../../game/control/carPlayable';

const _chaseH = blankHandoff();

/**
 * V01 · ctx.fleet: the vehicle generator service. Owns the defs, the instanced renderer, spawned physics vehicles
 * (budget: active bodies per quality tier, the rest frozen into fixed bodies, woken by proximity / hits), flying
 * panels, wreck fires, contact → crash damage (through D01), the specials of the driven def, previews.
 */

const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();
const _c = new THREE.Color();
const _v = new THREE.Vector3();
const _pt = new THREE.Vector3();
const _relV = new THREE.Vector3();
const _rv = { x: 0, y: 0, z: 0 };
const _fade = new THREE.Color(0.82, 0.8, 0.76);
const UP = new THREE.Vector3(0, 1, 0);
const DOWN = new THREE.Vector3(0, -1, 0);
const _gp = new THREE.Vector3();
const WARM = ['sedan', 'taxi', 'hatch', 'wagon', 'suv', 'pickup', 'sports', 'micro', 'van', 'bus', 'boxtruck'];

interface Fire {
  v: FleetVehicle;
  h: FireHandle;
  proxy: THREE.Object3D;
  t: number;
  /** Seconds at the start (smoulder fade). */
  t0: number;
  /** A silent wreck's embers + smoke column (fades out, does not spread fire). */
  smoulder: boolean;
  trail: TrailHandle | null;
}

/** mulberry32 */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export class FleetSystem implements IFleet, FeatureSystem, FleetHost {
  readonly name = 'fleet';
  readonly defs: VehicleDef[] = [];
  readonly colliders = new Map<number, FleetVehicle>();
  readonly vehicles: FleetVehicle[] = [];
  renderer: FleetRenderer | null = null;
  parts: FleetParts;
  /** V05: swinging panels, thrown wheels, fuel leaks of fleet vehicles. */
  readonly damage2: FleetDamage;
  /** Called by index.ts for every def (spawnables, playables). */
  onDef: ((d: VehicleDef) => void) | null = null;
  private infos = new Map<string, DefInfo>();
  private fires: Fire[] = [];
  private specials = new Map<string, (ctx: GameContext, def: VehicleDef) => SpecialHook>();
  private hook: SpecialHook | null = null;
  private hookDef: string | null = null;
  private frame = 0;
  private time = 0;
  private hitCd = new Map<number, number>();
  private cand: FleetVehicle[] = [];
  private paintMaskGeos = new Map<string, THREE.BufferGeometry>();
  private spawnedTotal = 0;
  private lastSpawn: { defId: string; o: FleetSpawnOpts } | null = null;
  private btnLabels: ((t: string) => void)[] = [];
  private btnIcons: ((t: string) => void)[] = [];
  /** V02 specials (sirens, tow, dummies, ice cream, water cannon); created in init. */
  jobs: FleetSpecials | null = null;
  private fireCd = new Map<number, number>();
  private previewObj: THREE.Object3D | null = null;
  private previewId = '';
  private previewYaw = 0;

  constructor(readonly ctx: GameContext) {
    this.parts = new FleetParts(ctx);
    this.damage2 = new FleetDamage(ctx, this);
    // V02's 29 cars first: they replace V01's starter defs of the same id (registerDef keeps the first of an id)
    for (const d of [...CAR_DEFS, ...SERVICE_DEFS, ...BIG_DEFS]) this.registerDef(d);
    for (const d of STARTER_DEFS) this.registerDef(d);
    // one binding for every vehicle special (V02 sirens, V03 dump beds, V07 chutes…): visible only when the driven def has one
    // T1 hook (U01): `when` = only while the driven vehicle has that special, so D-pad ← / → stay barrel rolls otherwise
    ctx.input.registerAction('fleet.special', { label: 'Vehicle special', keys: ['KeyV'], pad: ['SPECIAL2'], touch: 'r5', modes: ['car'], when: () => !!this.hook?.onSpecial });
    ctx.input.registerAction('fleet.special2', { label: 'Vehicle special 2', keys: ['KeyG'], pad: ['SPECIAL1'], touch: 'r4', modes: ['car'], when: () => !!this.hook?.onSpecial2 });
    const b1 = ctx.ui.addButton({ id: 'fleet.special', slot: 'r5', label: 'Special', icon: '✦', modes: ['car'], action: 'fleet.special', visible: () => !!this.hook?.onSpecial });
    const b2 = ctx.ui.addButton({ id: 'fleet.special2', slot: 'r4', label: 'Special 2', icon: '✧', modes: ['car'], action: 'fleet.special2', visible: () => !!this.hook?.onSpecial2 });
    this.btnLabels = [(t) => b1.setLabel(t), (t) => b2.setLabel(t)];
    this.btnIcons = [(t) => b1.setIcon(t), (t) => b2.setIcon(t)];
  }

  // ─────────────────────────────── defs ───────────────────────────────
  registerDef(d: VehicleDef): void {
    if (!d || !d.id || this.defs.some((x) => x.id === d.id)) return;
    this.defs.push(d);
    this.onDef?.(d);
  }

  def(id: string): VehicleDef | null {
    const s = id.toLowerCase().replace(/^fleet\./, '');
    return this.defs.find((d) => d.id === s) ?? this.defs.find((d) => d.name.toLowerCase() === s) ?? null;
  }

  info(def: VehicleDef): DefInfo {
    let i = this.infos.get(def.id);
    if (!i) {
      i = defInfo(def);
      this.infos.set(def.id, i);
    }
    return i;
  }

  randomDef(r: () => number = Math.random): VehicleDef {
    // cars more often than big vehicles
    const pool = this.defs.filter((d) => d.cls !== 'trailer' && d.cls !== 'machine' && !d.hidden);
    const w = pool.map((d) => (d.cls === 'bus' || d.cls === 'truck' ? 0.35 : 1));
    let t = r() * w.reduce((a, b) => a + b, 0);
    for (let i = 0; i < pool.length; i++) if ((t -= w[i]) <= 0) return pool[i];
    return pool[0];
  }

  private batchOf(def: VehicleDef): DefBatch {
    return this.renderer!.batchFor(this.info(def));
  }

  // ─────────────────────────────── lifecycle ───────────────────────────────
  init(): void {
    const { ctx } = this;
    this.renderer = new FleetRenderer(ctx.engine.scene, !!ctx.quality.current.shadows);
    this.jobs = new FleetSpecials(this);
    this.jobs.init();
    ctx.events.on('qualityChanged', () => this.renderer?.setShadows(!!this.ctx.quality.current.shadows));
    ctx.events.on('originShift', ({ delta }) => {
      if (!this.renderer) return;
      for (const b of this.renderer.batches.values()) b.shift(delta.x, delta.z);
      for (const v of this.vehicles) {
        v.position.x -= delta.x;
        v.position.z -= delta.z;
        if (v.goalX === v.goalX) {
          v.goalX -= delta.x; // ASK-T2-mxrg6lr5: driveTo goals are LOCAL
          v.goalZ -= delta.z;
        }
      }
      this.jobs?.shift(delta.x, delta.z);
    });
    ctx.events.on('contact', (e) => {
      if (!this.colliders.size) return;
      const a = this.colliders.get(e.h1);
      const b = this.colliders.get(e.h2);
      if (a) this.onContact(a, e.h2, b ?? null);
      if (b) this.onContact(b, e.h1, a ?? null);
    });
    // Z05 'Clean up world' (cleanup command / god menu): every wreck goes (editor placements and rig parts stay)
    ctx.events.on('physicsBudget.cleanup', ({ owner }) => {
      if (owner && owner !== 'fleet') return;
      for (let i = this.vehicles.length - 1; i >= 0; i--) {
        const v = this.vehicles[i];
        if (!v.alive || !v.dead || v.editor || v.pinned) continue;
        v.despawn();
        this.vehicles.splice(i, 1);
      }
    });
    // a D01 blast nearby wakes frozen vehicles first, so its push moves them
    ctx.events.on('damage.hit', ({ input }) => {
      if (!this.vehicles.length || input.radius <= 0) return;
      const r2 = (input.radius + 4) * (input.radius + 4);
      for (const v of this.vehicles) if (v.frozen && v.position.distanceToSquared(input.position) < r2) v.unfreeze();
    });
  }

  warmup(): void {
    const r = this.renderer;
    if (!r) return;
    // the common street cars pre-built (L1; L0 of three), the rest build lazily (≤ 1 per frame)
    for (const id of WARM) {
      const d = this.def(id);
      if (!d) continue;
      const b = this.batchOf(d);
      r.ensureBuilt(b, 1);
      if (id === 'sedan' || id === 'van' || id === 'bus') r.ensureBuilt(b, 0);
    }
    r.prewarm();
  }

  fixedUpdate(dt: number): void {
    for (const v of this.vehicles) v.fixedUpdate(dt);
    this.damage2.fixedUpdate(dt);
    const hook = this.hook;
    const ch = this.ctx.vehicle.chassis;
    if (hook?.fixedUpdate && ch && this.ctx.game.mode === 'car' && this.hookDef) {
      const def = this.def(this.hookDef);
      if (def) hook.fixedUpdate(dt, { body: ch, def, input: this.ctx.input.state });
    }
  }

  postStep(): void {
    for (const v of this.vehicles) v.postStep();
    this.parts.postStep();
  }

  update(dt: number, alpha: number): void {
    const r = this.renderer;
    if (!r) return;
    this.frame++;
    this.time += dt;
    for (const v of this.vehicles) v.update(dt, alpha);
    if (this.frame % 6 === 0) this.chaseStep();
    this.damage2.update(dt);
    this.parts.update(dt, alpha);
    this.updateFires(dt);
    this.updateSpecials(dt);
    this.jobs?.update(dt, this.ctx.engine.realDt);
    this.updatePreview(this.ctx.engine.realDt);
    this.bootCommand(this.ctx.engine.realDt);
    if (this.frame % 15 === 0) this.manage();
    const now = performance.now() / 1000;
    if (this.frame % 60 === 30) this.despawnFar(now);
    r.pack(this.ctx.engine.camera, lod0Distance(this.ctx.quality.level), FLEET.lod1, FLEET.far, now);
  }

  /** Every frame in every state: specials go quiet while paused / in the garage. */
  uiUpdate(realDt: number): void {
    const st = this.ctx.game.state;
    if (st !== 'paused' && st !== 'garage') return;
    this.jobs?.uiUpdate(realDt);
  }

  /** V02 recipe tuning: CONFIG.features.fleet.preview = def id → that vehicle on a turntable next to the player. */
  private updatePreview(realDt: number): void {
    const want = typeof FLEET.preview === 'string' ? FLEET.preview : '';
    if (want !== this.previewId) {
      this.dropPreview();
      this.previewId = want;
      const def = want ? this.def(want) : null;
      if (def) {
        this.previewObj = this.createPreview(def.id, def.body.palette[0]);
        this.previewObj.userData.perfOwner = 'fleet';
        this.ctx.engine.scene.add(this.previewObj);
      }
    }
    const o = this.previewObj;
    if (!o) return;
    const def = this.def(this.previewId);
    this.focus(_p);
    const f = this.ctx.engine.camera.getWorldDirection(_v);
    f.y = 0;
    if (f.lengthSq() < 1e-6) f.set(0, 0, 1);
    f.normalize();
    const side = 5 + (def ? Math.max(def.body.width, def.body.length * 0.5) : 3);
    const x = _p.x - f.z * side + f.x * 4, z = _p.z + f.x * side + f.z * 4;
    let y = _p.y;
    try {
      const g = this.ctx.world.groundHeightAt(x, z);
      if (Number.isFinite(g)) y = g;
    } catch {
      /* keep the focus height */
    }
    this.previewYaw = (this.previewYaw + realDt * 0.6) % (Math.PI * 2);
    o.position.set(x, y + 0.02, z);
    o.rotation.set(0, this.previewYaw, 0);
  }

  private dropPreview(): void {
    const o = this.previewObj;
    if (!o) return;
    o.removeFromParent();
    (o.userData.dispose as (() => void) | undefined)?.();
    this.previewObj = null;
  }

  dispose(): void {
    this.dropPreview();
    this.clear();
    this.hook?.dispose?.();
    this.hook = null;
    this.jobs?.dispose();
    this.jobs = null;
    this.renderer?.dispose();
    this.renderer = null;
    for (const g of this.paintMaskGeos.values()) g.dispose();
    this.paintMaskGeos.clear();
  }

  // ─────────────────────────────── spawning ───────────────────────────────
  spawn(defId: string, pose: Pose, o: FleetSpawnOpts = {}): FleetVehicleHandle | null {
    if (!this.renderer) return null;
    const seed = o.seed ?? ((Math.random() * 2 ** 31) | 0);
    const R = rng(seed);
    const def = defId === 'random' ? this.randomDef(R) : this.def(defId);
    if (!def) return null;
    const wreck = !!o.wreck;
    // over the cap: the oldest goes (V03: never a pinned rig part)
    while (this.vehicles.length >= FLEET.maxSpawned) {
      const i = this.vehicles.findIndex((x) => !x.pinned && !x.editor);
      if (i < 0) break;
      this.vehicles.splice(i, 1)[0].despawn();
    }
    const info = this.info(def);
    const batch = this.batchOf(def);
    // G06 editor placements size 0.1–10, everything else ×0.5–×4
    const s = o.editor ? THREE.MathUtils.clamp(o.scale ?? 1, 0.1, 10) : THREE.MathUtils.clamp(o.scale ?? 1, 0.5, 4);
    // colour + personality
    const pal = def.body.palette;
    _c.set(o.color ?? pal[Math.floor(R() * pal.length) % pal.length]);
    let quirks = 0;
    let faded = false;
    let dented = false;
    if (!o.color && !wreck && R() < FLEET.quirkChance) {
      const pick = R();
      if (pick < 0.2) quirks |= QUIRK.roofBox;
      else if (pick < 0.36) quirks |= QUIRK.surfboard;
      else if (pick < 0.52) quirks |= QUIRK.stickers;
      else if (pick < 0.68) quirks |= QUIRK.oddDoor;
      else if (pick < 0.8) quirks |= QUIRK.bikeRack;
      else if (pick < 0.9) faded = true;
      else dented = true;
      if (R() < 0.25) quirks |= QUIRK.stickers;
    }
    if (faded) _c.lerp(_fade, 0.35);
    // G06: a full rotation (banked / tipped placements); the lift follows the body's up
    if (o.rotation) _q.copy(o.rotation).normalize();
    else _q.setFromAxisAngle(UP, pose.yaw);
    _p.set(0, o.velocity && o.velocity.y < -1 ? 0 : FleetVehicle.lift(s), 0).applyQuaternion(_q).add(pose.position);
    const x = _p.x, y = _p.y, z = _p.z;
    _m.compose(_p.set(x, y, z), _q, _s.set(s, s, s));
    const slot = batch.add(_m, _c, R());
    batch.setQuirks(slot, quirks);
    if (o.finish) batch.setFinish(slot, finishCode(o.finish));
    if (dented && def.body.length < 6) {
      const sx = R() < 0.5 ? 1 : -1;
      const o4 = slot * 4;
      batch.dp[o4] = packDent(sx * def.body.width * 0.5, def.body.ground + 0.45, -def.body.length * 0.32);
      batch.ds[o4] = 0.11;
    }
    const v = new FleetVehicle(this, def, info, batch, slot, s);
    leakWatch.track(v, `fleet.${def.cls}`);
    v.spawnT = this.time;
    v.lookSeed = seed;
    v.position.set(x, y, z);
    v.quaternion.copy(_q);
    if (o.physics !== false) {
      v.createBody(x, y, z, pose.yaw, o.velocity ?? null, o.rotation ? _q : undefined);
      v.register();
      // no collider below yet (teleported, terrain streaming): hold it frozen in place until the ground exists
      if (!this.groundBelow(x, y, z)) {
        v.freeze();
        v.awaitGround = true;
      }
    }
    // a silent burnt-out wreck (G03 'wreck stays', `fleet wrecks`): dead, charred, no blast / death event / specials
    if (wreck) v.makeWreck(R);
    v.setAi(o.ai ?? (wreck ? 'none' : 'parked'), o.speed);
    if (o.ai === 'cruise') v.heading = pose.yaw;
    this.vehicles.push(v);
    this.spawnedTotal++;
    if (wreck) this.smoulder(v, o.smoulder ?? FLEET.wreckSmoulder);
    else this.jobs?.onSpawn(v);
    if (o.editor) {
      v.editor = true;
      if (o.frozen) v.editorHold(true);
    } else this.lastSpawn = { defId: def.id, o: { ...o, seed: undefined } };
    return v;
  }

  /** Last spawn again (U repeats it at the crosshair). */
  get last(): { defId: string; o: FleetSpawnOpts } | null {
    return this.lastSpawn;
  }

  near(center: THREE.Vector3, radius: number, out: FleetVehicleHandle[]): number {
    out.length = 0;
    const r2 = radius * radius;
    for (const v of this.vehicles) if (v.alive && v.position.distanceToSquared(center) <= r2) out.push(v);
    return out.length;
  }

  batch(defId: string): FleetBatch {
    const def = this.def(defId) ?? this.defs[0];
    return this.batchOf(def);
  }

  instancingGeometry(defId: string): THREE.BufferGeometry | null {
    const def = this.def(defId);
    if (!def || !this.renderer) return null;
    let g = this.paintMaskGeos.get(def.id);
    if (g) return g;
    const b = this.batchOf(def);
    this.renderer.ensureBuilt(b, 0);
    const src = b.layer0!.geo;
    g = new THREE.BufferGeometry();
    g.setAttribute('position', src.getAttribute('position'));
    g.setAttribute('normal', src.getAttribute('normal'));
    g.setAttribute('color', src.getAttribute('color'));
    const veh = src.getAttribute('aVeh') as THREE.BufferAttribute;
    const pm = new Float32Array(veh.count);
    for (let i = 0; i < veh.count; i++) {
      const v = veh.getX(i);
      pm[i] = v > 0.12 && v < 0.2 ? 0.25 : v; // beacons read as lamp lenses elsewhere
      if (veh.getZ(i) > 0.5) pm[i] = -1; // quirk geometry: callers without quirks should drop it
    }
    g.setAttribute('paintMask', new THREE.BufferAttribute(pm, 1));
    g.computeBoundingBox();
    g.computeBoundingSphere();
    this.paintMaskGeos.set(def.id, g);
    return g;
  }

  createVisual(defId: string, o: FleetSpawnOpts = {}): CarVisual {
    const def = this.def(defId) ?? this.defs[0];
    const b = this.batchOf(def);
    this.renderer!.ensureBuilt(b, 0);
    this.renderer!.ensureBuilt(b, 1);
    _c.set(o.color ?? def.body.palette[0]);
    const vis = new GenVisual(b, this.info(def), _c, THREE.MathUtils.clamp(o.scale ?? 1, 0.5, 4), o.seed ?? 1, () => this.renderer!.addLoose());
    if (o.finish) vis.setFinish(o.finish);
    return vis;
  }

  registerSpecial(id: string, make: (ctx: GameContext, def: VehicleDef) => SpecialHook): void {
    this.specials.set(id, make);
    this.hookDef = null; // re-resolve the driven def's hook
  }

  createPreview(defId: string, color: string, scale = 1): THREE.Object3D {
    const def = this.def(defId) ?? this.defs[0];
    const b = this.batchOf(def);
    const r = this.renderer!;
    r.ensureBuilt(b, 0);
    const group = new THREE.Group();
    group.name = `fleetPreview.${def.id}`;
    const mk = (src: THREE.BufferGeometry, n: number) => {
      const g = new THREE.BufferGeometry();
      for (const k of ['position', 'normal', 'color', 'aVeh']) g.setAttribute(k, src.getAttribute(k));
      g.setAttribute('aState', new THREE.InstancedBufferAttribute(new Float32Array(n * 4), 4));
      g.setAttribute('aDentP', new THREE.InstancedBufferAttribute(new Float32Array(n * 4), 4));
      g.setAttribute('aDentS', new THREE.InstancedBufferAttribute(new Float32Array(n * 4), 4));
      g.boundingSphere = src.boundingSphere?.clone() ?? null;
      const m = new THREE.InstancedMesh(g, r.material, n);
      m.castShadow = true;
      m.receiveShadow = true;
      m.customDepthMaterial = r.depth;
      return m;
    };
    const body = mk(b.layer0!.geo, 1);
    _c.set(color);
    body.setMatrixAt(0, _m.makeScale(scale, scale, scale));
    body.setColorAt(0, _c);
    group.add(body);
    const info = this.info(def);
    const wheelSrc = (r as unknown as { wheels: { geo: THREE.BufferGeometry } }).wheels.geo;
    const wheels = mk(wheelSrc, info.wheels.length);
    info.wheels.forEach((w, i) => {
      _q.setFromAxisAngle(UP, w.right ? Math.PI : 0);
      _m.compose(_p.set(w.x * scale, w.r * scale, w.z * scale), _q, _s.set(w.w * scale, w.r * scale, w.r * scale));
      wheels.setMatrixAt(i, _m);
      wheels.setColorAt(i, _c.setRGB(0.62, 0.65, 0.68));
    });
    group.add(wheels);
    group.userData.dispose = () => {
      body.geometry.dispose();
      wheels.geometry.dispose();
      body.dispose();
      wheels.dispose();
    };
    return group;
  }

  clear(): void {
    this.jobs?.tow.detach('');
    this.damage2.clear();
    for (const v of this.vehicles) v.despawn();
    this.vehicles.length = 0;
    this.parts.clear();
    for (const f of this.fires) this.stopFire(f);
    this.fires.length = 0;
    this.colliders.clear();
    this.hitCd.clear();
  }

  get stats(): { defs: number; live: number; physics: number; instances: number; draws: number } {
    let physics = 0;
    for (const v of this.vehicles) if (v.active) physics++;
    return {
      defs: this.defs.length,
      live: this.vehicles.length,
      physics,
      instances: this.renderer?.stats.instances ?? 0,
      draws: this.renderer?.stats.draws ?? 0,
    };
  }

  get extraStats(): { frozen: number; parts: number; fires: number; tris: number; spawnedTotal: number; wrecks: number } {
    let frozen = 0;
    let wrecks = 0;
    for (const v of this.vehicles) {
      if (v.frozen) frozen++;
      if (v.dead) wrecks++;
    }
    return { frozen, parts: this.parts.count, fires: this.fires.length, tris: this.renderer?.stats.tris ?? 0, spawnedTotal: this.spawnedTotal, wrecks };
  }

  // ─────────────────────────────── FleetHost ───────────────────────────────
  flyPart(v: FleetVehicle, part: number, vel: THREE.Vector3, spin: THREE.Vector3): void {
    if (this.damage2.tear(v, part, vel, spin)) return; // V05: a swinging panel flies from its open pose
    if (v.hideMask & (1 << part)) return;
    const q = this.ctx.quality.level;
    const cap = Math.round(FLEET.maxParts * (q === 'low' ? 0.35 : q === 'medium' ? 0.6 : 1));
    if (this.parts.spawn(v.batch, v.slot, part, v.position, v.quaternion, v.scale, vel, spin, cap, FLEET.partLife)) {
      v.hidePart(part);
      this.ctx.events.emit('partDetached', { part: `fleet:${part}`, position: v.position });
    }
  }

  /** V05 FleetDamageHost: a flying copy of `part` from pose p / q (a swinging panel's open pose). */
  spawnFlyer(v: FleetVehicle, part: number, p: THREE.Vector3, q: THREE.Quaternion, vel: THREE.Vector3, spin: THREE.Vector3): boolean {
    const ql = this.ctx.quality.level;
    const cap = Math.round(FLEET.maxParts * (ql === 'low' ? 0.35 : ql === 'medium' ? 0.6 : 1));
    if (!this.parts.spawn(v.batch, v.slot, part, p, q, v.scale, vel, spin, cap, FLEET.partLife)) return false;
    v.hidePart(part);
    this.ctx.events.emit('partDetached', { part: `fleet:${part}`, position: v.position });
    return true;
  }

  /** V05 FleetDamageHost: the rear half of a split vehicle (lives 2 × partLife). */
  spawnHalf(v: FleetVehicle, mask: number, wheelHide: number, center: THREE.Vector3, half: THREE.Vector3, mass: number, vel: THREE.Vector3, spin: THREE.Vector3): boolean {
    return this.parts.spawnHalf(v.batch, v.slot, mask, wheelHide, center, half, v.position, v.quaternion, v.scale, mass, vel, spin, FLEET.partLife * 2);
  }

  /** V05 FleetHost: after a D01 hit. */
  damage2Hit(v: FleetVehicle, hit: DamageHit, lp: THREE.Vector3, part: number): void {
    this.damage2.onHit(v, hit, lp, part);
  }

  /** V05 FleetHost: repaired / restored. */
  repaired(v: FleetVehicle): void {
    this.damage2.forget(v);
  }

  flyWheel(v: FleetVehicle, wheel: number, vel: THREE.Vector3, spin: THREE.Vector3): void {
    if (!this.renderer) return;
    this.parts.spawnWheel(this.renderer, v.batch, v.slot, wheel, v.position, v.quaternion, v.scale, vel, spin, FLEET.partLife);
  }

  ignite(v: FleetVehicle): void {
    if (this.fires.some((f) => f.v === v)) return;
    while (this.fires.length >= FLEET.maxFires) this.stopFire(this.fires.shift()!);
    const proxy = new THREE.Object3D();
    proxy.position.copy(v.position);
    this.ctx.engine.scene.add(proxy);
    const h = this.ctx.fx.attachFire(proxy, _v.set(0, v.colY * 0.9, 0), Math.max(0.8, v.scale) * (v.def.body.length > 6 ? 1.6 : 1));
    this.fires.push({ v, h, proxy, t: FLEET.fireTime, t0: FLEET.fireTime, smoulder: false, trail: null });
  }

  /**
   * A silent wreck still smouldering: low embers in the engine bay and a smoke column that thins out over `s` game
   * seconds (pooled with the wreck fires; never spreads fire). Without fx trails: a small fire for ≤ 12 s.
   */
  smoulder(v: FleetVehicle, s: number): void {
    if (!(s > 0) || !v.alive || this.fires.some((f) => f.v === v)) return;
    // ≤ 3 smoulders at once (the fx fire pool is shared with planes and real fires): the oldest one goes out
    let n = 0;
    for (const f of this.fires) if (f.smoulder) n++;
    if (n >= 3) {
      const i = this.fires.findIndex((f) => f.smoulder);
      this.stopFire(this.fires[i]);
      this.fires.splice(i, 1);
    }
    while (this.fires.length >= FLEET.maxFires) this.stopFire(this.fires.shift()!);
    const proxy = new THREE.Object3D();
    proxy.position.copy(v.position);
    proxy.quaternion.copy(v.quaternion);
    this.ctx.engine.scene.add(proxy);
    const size = Math.max(0.8, v.scale) * (v.def.body.length > 6 ? 1.4 : 0.95);
    _v.set(0, v.colY + 0.15 * v.scale, v.def.body.length * 0.22 * v.scale);
    const trail = this.ctx.fx.attachTrail?.(proxy, _v, { fire: FLEET.wreckEmbers, smoke: FLEET.wreckSmoke, size }) ?? null;
    const t = trail ? s : Math.min(12, s);
    const h = trail ?? this.ctx.fx.attachFire(proxy, _v, size * 0.45);
    this.fires.push({ v, h, proxy, t, t0: t, smoulder: true, trail });
  }

  /** V01 FleetHost: a spawned vehicle was destroyed (V02 specials: sprinkle bomb, dummies). */
  died(v: FleetVehicle): void {
    this.jobs?.onDeath(v);
  }

  /** V02 water cannon: put out the wreck fires within r of p (LOCAL); returns how many. */
  extinguishNear(p: THREE.Vector3, r: number): number {
    let n = 0;
    const r2 = r * r;
    for (let i = this.fires.length - 1; i >= 0; i--) {
      const f = this.fires[i];
      if (f.v.position.distanceToSquared(p) > r2) continue;
      this.stopFire(f);
      this.fires.splice(i, 1);
      n++;
    }
    return n;
  }

  /** Is this vehicle a burning wreck right now? (a smouldering one is not: it only smokes) */
  burning(v: FleetVehicle): boolean {
    for (const f of this.fires) if (f.v === v && !f.smoulder) return true;
    return false;
  }

  extinguish(v: FleetVehicle): void {
    const i = this.fires.findIndex((f) => f.v === v);
    if (i < 0) return;
    this.stopFire(this.fires[i]);
    this.fires.splice(i, 1);
  }

  private stopFire(f: Fire): void {
    f.h.stop();
    f.proxy.removeFromParent();
  }

  private updateFires(dt: number): void {
    for (let i = this.fires.length - 1; i >= 0; i--) {
      const f = this.fires[i];
      f.t -= dt;
      if (f.t <= 0 || !f.v.alive) {
        this.stopFire(f);
        this.fires.splice(i, 1);
        continue;
      }
      f.proxy.position.copy(f.v.position);
      f.proxy.quaternion.copy(f.v.quaternion);
      // smoulder: the embers die first, the smoke column thins out
      if (f.trail) {
        const k = f.t / Math.max(1e-3, f.t0);
        f.trail.setIntensity(FLEET.wreckEmbers * k * k, FLEET.wreckSmoke * (0.25 + 0.75 * k));
      }
    }
  }

  // ─────────────────────────────── crashes → damage ───────────────────────────────
  private onContact(v: FleetVehicle, otherHandle: number, otherFleet: FleetVehicle | null): void {
    if (v.alive && v.dead && this.fires.length) this.spreadFire(v, otherHandle, otherFleet);
    if (!v.alive || v.dead) return;
    const cd = this.hitCd.get(v.id) ?? -1;
    if (this.time < cd) return;
    const world = this.ctx.physics.world;
    const other = world.getCollider(otherHandle);
    const ob = other?.parent() ?? null;
    let ovx = 0, ovy = 0, ovz = 0;
    let oMass = 1e6;
    const chassis = this.ctx.vehicle.chassis;
    if (otherFleet) {
      ovx = otherFleet.preVel.x;
      ovy = otherFleet.preVel.y;
      ovz = otherFleet.preVel.z;
      oMass = otherFleet.mass;
    } else if (ob && chassis && ob.handle === chassis.handle) {
      const pv = (this.ctx.vehicle as { preVelocity?: THREE.Vector3 }).preVelocity;
      if (pv) (ovx = pv.x), (ovy = pv.y), (ovz = pv.z);
      oMass = (this.ctx.vehicle as { mass?: number }).mass ?? 1400;
    } else if (ob && ob.isDynamic()) {
      const lv = ob.linvel();
      ovx = lv.x;
      ovy = lv.y;
      ovz = lv.z;
      oMass = ob.mass();
    }
    if (v.frozen) v.unfreeze();
    const closing = len3(v.preVel.x - ovx, v.preVel.y - ovy, v.preVel.z - ovz);
    if (closing < FLEET.impactMinSpeed) return;
    this.hitCd.set(v.id, this.time + 0.3);
    const massK = THREE.MathUtils.clamp(oMass / v.mass, 0.35, 3);
    const amount = (closing - FLEET.impactMinSpeed) * FLEET.impactDp * massK * 1.6;
    // contact point
    let n = 0;
    _pt.set(0, 0, 0);
    if (other && v.collider) {
      world.contactPair(v.collider, other, (manifold) => {
        const c = manifold.numSolverContacts();
        for (let i = 0; i < c; i++) {
          const p = manifold.solverContactPoint(i, _rv);
          if (p) {
            _pt.x += p.x;
            _pt.y += p.y;
            _pt.z += p.z;
            n++;
          }
        }
      });
    }
    if (n > 0) _pt.multiplyScalar(1 / n);
    else _pt.copy(v.position).addScaledVector(UP, v.colY);
    const dmg = this.ctx.damage;
    if (dmg && v.destructible) {
      // V05: the hit's relative velocity (wheels come off only in fast corner hits)
      _relV.set(v.preVel.x - ovx, v.preVel.y - ovy, v.preVel.z - ovz);
      dmg.apply({ position: _pt, radius: 0.6, impulse: 0, damage: amount, kind: 'impact', target: v.destructible, source: 'fleet.crash', push: false, velocity: _relV });
    }
    const isPlayer = !!(ob && chassis && ob.handle === chassis.handle);
    if (!isPlayer && closing > 9) this.ctx.events.emit('parkedCarHit', { position: _pt, speed: closing });
  }

  /** V02: a burning wreck (towed through traffic…) sets fire to what it hits: D01 'fire' damage, ≤ 2 / s per wreck. */
  private spreadFire(v: FleetVehicle, otherHandle: number, otherFleet: FleetVehicle | null): void {
    if (!this.burning(v)) return;
    const cd = this.fireCd.get(v.id) ?? -1;
    if (this.time < cd) return;
    this.fireCd.set(v.id, this.time + 0.5);
    const dmg = this.ctx.damage;
    if (!dmg) return;
    if (otherFleet && otherFleet.alive && !otherFleet.dead && otherFleet.destructible) {
      dmg.apply({ position: otherFleet.position, radius: 1, impulse: 0, damage: 35, kind: 'fire', target: otherFleet.destructible, source: 'fleet.fire', push: false, noDedupe: true });
      if (otherFleet.dp > otherFleet.def.hp * 0.5) this.ignite(otherFleet);
      return;
    }
    const other = this.ctx.physics.world.getCollider(otherHandle);
    if (!other) return;
    const t = other.translation();
    _pt.set((t.x + v.position.x) / 2, (t.y + v.position.y) / 2 + 0.5, (t.z + v.position.z) / 2);
    dmg.apply({ position: _pt, radius: 2.5, impulse: 0, damage: 18, kind: 'fire', source: 'fleet.fire', sourceRef: v, push: false, noDedupe: true });
  }

  // ─────────────────────────────── budget / freeze / despawn ───────────────────────────────
  private focus(out: THREE.Vector3): number {
    const f = this.ctx.control?.active?.focus;
    if (f) out.copy(f);
    else out.copy(this.ctx.engine.camera.position);
    return this.ctx.game.mode === 'car' ? Math.abs(this.ctx.vehicle.state.speed) : 0;
  }

  /** A WORLD collider within 300 m under (x, y + 1, z)? */
  private groundBelow(x: number, y: number, z: number): boolean {
    _gp.set(x, y + 1, z);
    return !!this.ctx.physics.raycast(_gp, DOWN, 300, groups(G.ALL, G.WORLD));
  }

  /** `fleet chase`: every chasing vehicle's driveTo goal = where the player is now (≈ 10 Hz). */
  private chaseStep(): void {
    let px = NaN, pz = 0;
    for (const v of this.vehicles) {
      if (!v.chase || !v.alive || v.dead) continue;
      if (px !== px) {
        const st = this.ctx.game.state;
        if (st !== 'driving' && st !== 'paused') return;
        const h = this.ctx.control.handoff(_chaseH);
        px = h.position.x;
        pz = h.position.z;
      }
      v.driveTo(px, pz, v.speed);
      v.chase = true;
    }
  }

  private manage(): void {
    if (!this.vehicles.length) return;
    for (const v of this.vehicles) if (v.awaitGround && v.alive && this.groundBelow(v.position.x, v.position.y, v.position.z)) v.groundReady();
    // V02: cruising cars drive with their headlights on at night (taxi roof signs glow), parked ones stay dark
    const night = GLOBAL_UNIFORMS.uNight.value > 0.35;
    for (const v of this.vehicles) {
      if (!v.alive || v.dead) continue;
      const want = night && v.ai === 'cruise' ? v.lights | LIGHT.head : v.lights & ~LIGHT.head;
      if (want !== v.lights) v.setLights(want);
    }
    const speed = this.focus(_p);
    const cap = activeCap(this.ctx.quality.level);
    const wake = FLEET.wakeRadius + speed * FLEET.wakeLead;
    const w2 = wake * wake;
    let active = 0;
    for (const v of this.vehicles) {
      if (!v.body) continue;
      if (v.frozen && v.position.distanceToSquared(_p) < w2) v.unfreeze();
      if (v.active) active++;
    }
    if (active <= cap) return;
    const c = this.cand;
    c.length = 0;
    for (const v of this.vehicles) if (v.active && v.settled && !v.pinned && !v.editor && v.position.distanceToSquared(_p) > w2) c.push(v);
    c.sort((a, b) => b.position.distanceToSquared(_p) - a.position.distanceToSquared(_p));
    for (const v of c) {
      if (active <= cap) break;
      v.freeze();
      active--;
    }
    c.length = 0;
  }

  private despawnFar(now: number): void {
    this.focus(_p);
    const d2 = FLEET.despawnDist * FLEET.despawnDist;
    let wrecks = 0; // newest first: the world remembers the latest keepWrecks wrecks (Z05)
    for (let i = this.vehicles.length - 1; i >= 0; i--) {
      const v = this.vehicles[i];
      if (!v.alive) {
        this.vehicles.splice(i, 1);
        continue;
      }
      if (v.dead && wrecks++ < FLEET.keepWrecks) continue;
      if (!v.pinned && !v.editor && v.position.distanceToSquared(_p) > d2 && now - v.batch.seen[v.slot] > FLEET.despawnUnseen) {
        v.despawn();
        this.vehicles.splice(i, 1);
      }
    }
  }

  despawnVehicle(v: FleetVehicle): void {
    v.despawn();
    const i = this.vehicles.indexOf(v);
    if (i >= 0) this.vehicles.splice(i, 1);
  }

  /** ?fleet=rain 20 (deep link / smoke): runs `fleet <that>` once, 1.5 s after driving starts. */
  private bootCmd: string | null = typeof location !== 'undefined' ? new URLSearchParams(location.search).get('fleet') : null;
  private bootT = 0;
  private bootCommand(realDt: number): void {
    if (!this.bootCmd || this.ctx.game.state !== 'driving') return;
    this.bootT += Math.min(0.1, realDt || 0);
    if (this.bootT < 1.5) return;
    const c = this.bootCmd;
    this.bootCmd = null;
    try {
      console.info('[fleet] boot command:', c, '→', this.ctx.commands.run(c.split(';').map((x) => { const w = x.trim().split(/\s+/)[0] ?? ''; return w === 'wait' || this.ctx.commands.has(w) ? x : 'fleet ' + x.trim(); }).join(';')));
    } catch (err) {
      console.error('[fleet] boot command failed', err);
    }
  }

  // ─────────────────────────────── specials of the driven def ───────────────────────────────
  /** Last label 1, label 2, icon 1, icon 2 pushed to the buttons. */
  private shown = ['', '', '', ''];

  private showBtn(i: number, text: string, set: ((t: string) => void) | undefined): void {
    if (this.shown[i] === text) return;
    this.shown[i] = text;
    set?.(text);
  }

  private updateSpecials(dt: number): void {
    const id = (this.ctx.vehicle as { defId?: string | null }).defId ?? null;
    const drivenId = this.ctx.game.mode === 'car' ? id : null;
    if (drivenId !== this.hookDef) {
      this.hook?.dispose?.();
      this.hook = null;
      this.hookDef = drivenId;
      const def = drivenId ? this.def(drivenId) : null;
      const make = def?.special ? this.specials.get(def.special) : undefined;
      if (def && make) {
        try {
          this.hook = make(this.ctx, def);
        } catch (err) {
          console.error('[fleet] special hook failed', err);
        }
      }
      this.shown[0] = this.shown[1] = this.shown[2] = this.shown[3] = '';
    }
    // labels / icons may change while driving (V03: HITCH ↔ UNHITCH, the trailer's DUMP / RAMP / LOGS)
    const lab = this.hook?.label;
    const ic = this.hook?.icon;
    this.showBtn(0, lab?.[0] ?? 'Special', this.btnLabels[0]);
    this.showBtn(1, lab?.[1] ?? 'Special 2', this.btnLabels[1]);
    this.showBtn(2, ic?.[0] ?? '✦', this.btnIcons[0]);
    this.showBtn(3, ic?.[1] ?? '✧', this.btnIcons[1]);
    if (this.ctx.input.pressed('fleet.special')) this.hook?.onSpecial?.();
    if (this.ctx.input.pressed('fleet.special2')) this.hook?.onSpecial2?.();
    this.hook?.update?.(dt);
  }
}

