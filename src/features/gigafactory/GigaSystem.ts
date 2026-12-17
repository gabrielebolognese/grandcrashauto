import * as THREE from 'three';
import type { GameContext, HudButtonHandle } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import { reportError } from '../../core/debugOverlay';
import { warmMaterials } from '../../core/warm';
import { CONFIG } from '../../config';
import { layoutCached } from '../towns/gen';
import type { FleetVehicle } from '../fleet/FleetVehicle';
import type { DefBatch } from '../fleet/render/FleetRenderer';
import type { PlayerVehicle } from '../../vehicle/PlayerVehicle';
import { cloneBuild, type CarBuild } from '../../vehicle/CarBuild';
import { GIGA } from './config';
import { armMaterial, glassMaterial, glowMaterial, groundAt, partsMaterial, Plant, sharedArmGeos, solidMaterial } from './Plant';
import { Line } from './Line';
import { Robots, type Arm } from './Robots';
import { Breakables } from './Breakables';
import { Ride } from './Ride';
import { Workers } from './Workers';
import { Frankens, weldPose } from './Franken';
import type { FrankenRecipe, GigaSiteInfo, IGigafactory, LineOrder, PlantSize } from './types';
import { gigaCommand } from './agent';
import { klaxon } from './sound';

const _p = new THREE.Vector3();
const _v = new THREE.Vector3();
const _n = new THREE.Vector3(0, 1, 0);
const _c = new THREE.Color();
const _uv = { x: 0, y: 0 };

interface HayState {
  on: boolean;
  t: number;
  cause: string;
  /** Recent hall damage (time, dp) for the haywire threshold. */
  hits: number[];
}

/** Hero-car models → the fleet def a Frankencar uses for them. */
const MODEL_DEF: Record<string, string> = { coupe: 'coupe2', muscle: 'muscle2', hatch: 'hatch', suv: 'suv2' };

/**
 * T6-N09 · Gigafactories: the start city's plant (surveyed north / east of the city), one per big S05 town (≥ 40 lots),
 * spawned ones. Streams them (build ≤ buildR through ctx.tasks, drop > dropR), runs the line, the arms, the breakables,
 * the build ride and HAYWIRE (arms grab / weld / throw / spray, presses stamp, the conveyor races).
 */
export class GigaSystem implements FeatureSystem, IGigafactory {
  readonly name = 'gigafactory';
  readonly list: Plant[] = [];
  readonly line: Line;
  readonly robots: Robots;
  readonly breaks: Breakables;
  readonly ride: Ride;
  readonly workers: Workers;
  readonly frankens: Frankens;
  readonly stats = { builds: 0, haywires: 0, welds: 0, thrown: 0, stamped: 0, poured: 0 };
  /** LINE ORDER (giga order / the garage's factory mode); null = surprise. */
  order: LineOrder | null = null;
  button: HudButtonHandle | null = null;
  private nextId = 1;
  private citySurveyed = false;
  private surveyJob = false;
  private readonly hay = new Map<Plant, HayState>();
  private readonly live: FleetVehicle[] = [];
  private offs: (() => void)[] = [];
  private warmed = false;
  private time = 0;
  private plateArmed = true;
  private nearPlate: Plant | null = null;
  private uiT = 0;

  constructor(readonly ctx: GameContext) {
    this.line = new Line(ctx);
    this.robots = new Robots(this);
    this.breaks = new Breakables(this);
    this.ride = new Ride(this);
    this.workers = new Workers(this);
    this.frankens = new Frankens(ctx);
    ctx.gigafactory = this;
  }

  get sites(): readonly GigaSiteInfo[] {
    return this.list;
  }

  init(): void {
    const ctx = this.ctx;
    this.frankens.init();
    const prev = ctx.carInteract;
    ctx.carInteract = () => this.interact() || (prev ? prev() : false);
    this.offs.push(
      ctx.events.on('towns.loaded', ({ key }) => void ctx.tasks.enqueue('gigafactory.towns', () => this.townLoaded(key))),
      ctx.events.on('towns.unloaded', ({ key }) => {
        for (const s of [...this.list]) if (s.town === key) this.removeSite(s.id);
      }),
      ctx.events.on('damage.hit', ({ input }) => {
        if (input.source?.startsWith('gigafactory')) return;
        for (const p of this.list) {
          if (!p.built) continue;
          const dx = input.position.x - p.position.x, dz = input.position.z - p.position.z;
          if (dx * dx + dz * dz > (p.radius + input.radius + 40) ** 2) continue;
          this.breaks.onDamage(p, input);
          if (input.kind === 'explosion' || input.kind === 'shake') this.workers.blast(p, input.position, input.radius * 2 + 4, Math.min(30, (input.impulse || 10) * 1.2));
          // a rocket / bomb inside the hall = HAYWIRE at once
          if (input.kind === 'explosion' && input.radius >= 3 && p.inHall(input.position.x, input.position.z, 4)) this.haywire(p, true, 'damage');
        }
      }),
      ctx.events.on('impact', (e) => {
        if (e.speed * 3.6 < GIGA.crashKmh) return;
        for (const p of this.list) {
          if (!p.built || !p.inHall(e.position.x, e.position.z, 1)) continue;
          if (this.ride.active && this.ride.plant === p) continue;
          this.haywire(p, true, 'crash');
        }
      }),
      ctx.events.on('physicsBudget.cleanup', () => this.restore()),
      ctx.events.on('originShift', ({ delta }) => {
        this.line.originShift(delta.x, delta.z);
        this.ride.originShift(delta.x, delta.z);
      }),
    );
    const dmg = ctx.damage;
    if (dmg) this.offs.push(dmg.onRestore((o) => (o?.near ? undefined : this.restore())));
  }

  // ─────────────────────────────── sites ───────────────────────────────
  addSite(o: { position: THREE.Vector3; yaw: number; size: PlantSize; seed?: number; name?: string }): number {
    const off = this.ctx.origin.offset;
    const id = this.nextId++;
    const p = new Plant(id, o.name ?? (o.size === 'city' ? 'Gigafactory' : `Gigafactory ${id}`), o.size, o.seed ?? (id * 7919) >>> 0, o.position.x + off.x, o.position.z + off.z, o.yaw);
    p.sync(this.ctx);
    this.list.push(p);
    return id;
  }

  removeSite(id: number): void {
    const i = this.list.findIndex((p) => p.id === id);
    if (i < 0) return;
    this.unbuild(this.list[i]);
    this.list.splice(i, 1);
  }

  byId(id: number): Plant | null {
    return this.list.find((p) => p.id === id) ?? null;
  }

  nearest(pos: THREE.Vector3): Plant | null {
    let best: Plant | null = null, bd = Infinity;
    for (const p of this.list) {
      p.sync(this.ctx);
      const d = p.position.distanceToSquared(pos);
      if (d < bd) {
        bd = d;
        best = p;
      }
    }
    return best;
  }

  /** The built plant nearest the focus. */
  builtNear(): Plant | null {
    const f = this.focus;
    let best: Plant | null = null, bd = Infinity;
    for (const p of this.list) {
      if (!p.built) continue;
      const d = f ? p.position.distanceToSquared(f) : 0;
      if (d < bd) {
        bd = d;
        best = p;
      }
    }
    return best;
  }

  get focus(): THREE.Vector3 | null {
    try {
      const f = this.ctx.control.active?.focus;
      if (f) return f;
    } catch {
      /* control not ready */
    }
    return this.ctx.vehicle.active ? this.ctx.vehicle.state.position : null;
  }

  // ─────────────────────────────── the city plant (sliced survey) ───────────────────────────────
  ensureCity(): void {
    if (this.citySurveyed) return;
    this.surveyCity();
    this.ctx.tasks.flush('gigafactory.survey');
  }

  private surveyCity(): void {
    if (this.surveyJob || this.citySurveyed) return;
    this.surveyJob = true;
    const ctx = this.ctx;
    const cb = CONFIG.world.cityBounds;
    const all: { ax: number; az: number }[] = [];
    // north of the city (the line runs east–west), then further east (past the scrapyard)
    for (let x = cb.minX + 170; x <= cb.maxX + 230; x += 60) for (let z = cb.minZ - 280; z >= cb.minZ - 640; z -= 60) all.push({ ax: x, az: z });
    for (let x = cb.maxX + 650; x <= cb.maxX + 1100; x += 60) for (let z = -360; z <= 300; z += 60) all.push({ ax: x, az: z });
    const cands: { ax: number; az: number; score: number }[] = [];
    let i = 0, k = 0;
    const W = 640, D = 260;
    ctx.tasks.enqueue('gigafactory.survey', () => {
      const o = ctx.origin.offset;
      for (let n = 0; n < 3 && i < all.length; n++, i++) {
        const c = all[i];
        if (this.nearOther(c.ax, c.az, 420)) continue;
        let max = -Infinity, min = Infinity, wet = false;
        for (let a = 0; a <= 8; a++) {
          for (let b = 0; b <= 4; b++) {
            const x = c.ax - W / 2 + (W * a) / 8 - o.x, z = c.az - D / 2 + (D * b) / 4 - o.z;
            const h = groundAt(ctx, x, z);
            if (h > max) max = h;
            if (h < min) min = h;
            try {
              if (ctx.world.isDeepWater(x, z) || h < 0.4) wet = true;
            } catch {
              /* world */
            }
          }
        }
        if (wet) continue;
        const dCity = Math.max(0, c.az < cb.minZ ? cb.minZ - c.az : c.ax - cb.maxX);
        cands.push({ ax: c.ax, az: c.az, score: max - min + dCity / 150 });
      }
      if (i < all.length) return false;
      if (k === 0) cands.sort((a, b) => a.score - b.score);
      while (k < cands.length) {
        const c = cands[k++];
        if (!this.roadIn(c.ax, c.az, W, D, 0)) {
          this.placeCity(c.ax, c.az);
          return true;
        }
        if (k % 3 === 0) return false;
      }
      this.placeCity(cands[0]?.ax ?? cb.maxX + 900, cands[0]?.az ?? -60);
      return true;
    });
  }

  /** Another big site (a scrapyard, another plant) within r m (ABSOLUTE)? */
  private nearOther(ax: number, az: number, r: number): boolean {
    const o = this.ctx.origin.offset;
    for (const s of this.ctx.scrapyards?.sites ?? []) {
      const dx = s.position.x + o.x - ax, dz = s.position.z + o.z - az;
      if (dx * dx + dz * dz < r * r) return true;
    }
    for (const p of this.list) {
      const dx = p.ax - ax, dz = p.az - az;
      if (dx * dx + dz * dz < r * r) return true;
    }
    return false;
  }

  private placeCity(ax: number, az: number): void {
    if (this.citySurveyed) return;
    this.citySurveyed = true;
    this.surveyJob = false;
    const o = this.ctx.origin.offset;
    this.addSite({ position: _p.set(ax - o.x, 0, az - o.z), yaw: 0, size: 'city', seed: 0x61a7f, name: 'Gigafactory' });
  }

  /** Any highway / road sample inside the rectangle (ABSOLUTE centre, W × D, yaw)? */
  private roadIn(ax: number, az: number, W: number, D: number, yaw: number, step = 16): boolean {
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    const c = Math.cos(yaw), s = Math.sin(yaw);
    for (let u = -W / 2 - 6; u <= W / 2 + 6; u += step) {
      for (let v = -D / 2 - 6; v <= D / 2 + 6; v += step) {
        const x = ax + u * c + v * s - o.x, z = az - u * s + v * c - o.z;
        try {
          if (ctx.world.isOnHighway?.(x, z)) return true;
          if (ctx.highways?.roadHeightAt(x, z) != null) return true;
        } catch {
          /* not ready */
        }
      }
    }
    return false;
  }

  // ─────────────────────────────── town plants ───────────────────────────────
  private townLoaded(key: string): boolean {
    if (this.list.some((p) => p.town === key)) return true;
    const L = layoutCached(key);
    if (!L || L.lots.length < 40) return true;
    let mx = 0, mz = 0;
    for (const l of L.lots) {
      mx += l.box.x;
      mz += l.box.z;
    }
    mx /= L.lots.length;
    mz /= L.lots.length;
    let sxx = 0, sxz = 0, szz = 0;
    for (const l of L.lots) {
      const dx = l.box.x - mx, dz = l.box.z - mz;
      sxx += dx * dx;
      sxz += dx * dz;
      szz += dz * dz;
    }
    const ang = 0.5 * Math.atan2(2 * sxz, sxx - szz);
    const ax = Math.cos(ang), az = Math.sin(ang);
    const px = -az, pz = ax;
    let across = 0;
    for (const l of L.lots) across = Math.max(across, Math.abs((l.box.x - mx) * px + (l.box.z - mz) * pz));
    const o = this.ctx.origin.offset;
    let best: { x: number; z: number; yaw: number; score: number } | null = null;
    for (const side of [-1, 1]) {
      for (const t of [0, -0.4, 0.4]) {
        const off = across + 150;
        const x = mx + px * off * side + ax * 120 * t, z = mz + pz * off * side + az * 120 * t;
        if (this.nearOther(x, z, 260)) continue;
        const yaw = Math.atan2(ax, az) - Math.PI / 2; // the line runs along the town's main street
        let max = -Infinity, min = Infinity, wet = false;
        for (let a = -2; a <= 2; a++) {
          for (let b = -2; b <= 2; b++) {
            const sx = x + ax * a * 70 + px * b * 30 - o.x, sz = z + az * a * 70 + pz * b * 30 - o.z;
            const h = groundAt(this.ctx, sx, sz);
            max = Math.max(max, h);
            min = Math.min(min, h);
            try {
              if (this.ctx.world.isDeepWater(sx, sz) || h < 0.4) wet = true;
            } catch {
              /* world */
            }
          }
        }
        if (wet) continue;
        let score = max - min + Math.abs(t) * 2;
        if ((!best || score < best.score) && this.roadIn(x, z, 300, 130, yaw, 20)) score += 50;
        if (!best || score < best.score) best = { x, z, yaw, score };
      }
    }
    if (!best || best.score > 30) return true;
    const id = this.addSite({ position: _p.set(best.x - o.x, 0, best.z - o.z), yaw: best.yaw, size: 'town', seed: L.site.seed ^ 0x61a7, name: `Gigafactory · ${L.site.name}` });
    const p = this.byId(id);
    if (p) p.town = key;
    return true;
  }

  // ─────────────────────────────── streaming ───────────────────────────────
  private stream(): void {
    const f = this.focus;
    if (!f) return;
    for (const p of this.list) {
      p.sync(this.ctx);
      const dx = f.x - p.position.x, dz = f.z - p.position.z;
      p.dist = Math.max(0, Math.sqrt(dx * dx + dz * dz) - p.radius * 0.5);
      if (!p.built && !p.building && p.dist < GIGA.buildR) this.buildSite(p);
      else if (p.built && p.dist > GIGA.dropR && p.hold <= 0) this.unbuild(p);
    }
  }

  private buildSite(p: Plant): void {
    p.building = true;
    let step = 0;
    if (!this.warmed) {
      this.warmed = true;
      try {
        const geos = sharedArmGeos();
        warmMaterials(this.ctx, [
          { material: solidMaterial(), shadow: true },
          { material: glassMaterial() },
          { material: glassMaterial(), instanced: true },
          { material: glowMaterial() },
          { material: armMaterial(), instanced: 'color', shadow: true, geometry: geos[2] },
          { material: partsMaterial(), instanced: 'color', shadow: true },
          { material: solidMaterial(), instanced: true },
        ]);
      } catch {
        /* warm-up is best effort */
      }
    }
    this.ctx.tasks.enqueue(`gigafactory.build${p.id}`, () => {
      if (!this.list.includes(p)) return true;
      try {
        if (step === 0) p.survey(this.ctx);
        else if (step === 1) p.buildMeshes(this.ctx);
        else {
          const ctx = this.ctx;
          ctx.engine.scene.add(p.root!);
          p.built = true;
          const r = p.radius + 12;
          p.staticId = ctx.colliders.addStatic('gigafactory', { minX: p.ax - r, maxX: p.ax + r, minY: p.y - 30, maxY: p.y + 40, minZ: p.az - r, maxZ: p.az + r }, () => p.buildColliders(ctx));
          this.line.siteBuilt(p);
          this.robots.siteBuilt(p);
          this.breaks.siteBuilt(p);
          this.workers.siteBuilt(p);
          p.building = false;
          return true;
        }
      } catch (err) {
        reportError(`[gigafactory] build ${p.name} failed`, err);
        p.building = false;
        return true;
      }
      step++;
      return false;
    });
  }

  private unbuild(p: Plant): void {
    this.ctx.tasks.cancel(`gigafactory.build${p.id}`);
    p.building = false;
    if (this.ride.plant === p) this.ride.end(false);
    if (!p.built && !p.root) return;
    this.robots.siteGone(p);
    this.workers.siteGone(p);
    this.breaks.siteGone(p);
    this.line.siteGone(p);
    if (p.staticId >= 0) this.ctx.colliders.remove(p.staticId);
    p.staticId = -1;
    p.dispose();
    p.built = false;
    this.hay.delete(p);
  }

  // ─────────────────────────────── per frame ───────────────────────────────
  update(dt: number): void {
    const ctx = this.ctx;
    this.time += dt;
    if (!this.citySurveyed && ctx.game.state === 'driving') this.surveyCity();
    for (const p of this.list) if (p.hold > 0) p.hold -= dt;
    this.stream();
    for (const p of this.list) {
      if (!p.built) continue;
      const animate = p.dist < GIGA.animR;
      const h = this.hay.get(p);
      if (h?.on) {
        h.t += dt;
        const S = this.line.state(p);
        if (S) S.speed = GIGA.haywireSpeed + (GIGA.haywireMax - GIGA.haywireSpeed) * Math.min(1, h.t / GIGA.haywireRampS);
      }
      this.line.update(p, dt, animate);
      if (animate || h?.on) this.robots.update(p, dt, animate, this.time);
      this.breaks.update(p, dt, animate);
      this.workers.update(p, dt, animate);
    }
    this.ride.update(dt);
    if (ctx.game.state === 'driving') {
      this.plateCheck();
      this.padRescue();
    }
    // prune the live list
    for (let i = this.live.length - 1; i >= 0; i--) if (!this.live[i].alive) this.live.splice(i, 1);
  }

  uiUpdate(realDt: number): void {
    this.uiT -= realDt;
    if (this.uiT > 0) return;
    this.uiT = 0.2;
    this.nearPlate = null;
    if (this.ride.active || this.ctx.game.state !== 'driving' || this.ctx.game.mode !== 'car' || !this.ctx.vehicle.active) return;
    const f = this.ctx.vehicle.state.position;
    for (const p of this.list) {
      if (!p.built || p.dist > 400) continue;
      if (this.plateDist(p, f.x, f.z) < 26) {
        this.nearPlate = p;
        break;
      }
    }
  }

  /** A car that arrived (teleport) or sank below the pad's top inside the site is put back on top. */
  private padRescue(): void {
    const ctx = this.ctx;
    if (ctx.game.mode !== 'car' || !ctx.vehicle.active || this.ride.active || this.robots.holdingPlayer()) return;
    const pos = ctx.vehicle.state.position;
    for (const p of this.list) {
      if (!p.built || p.dist > 200 || !p.inSite(pos.x, pos.z, -1)) continue;
      if (pos.y < p.y - 0.4 && pos.y > p.y - p.skirt - 6) {
        const f = ctx.vehicle.state.forward;
        ctx.vehicle.reset({ position: { x: pos.x, y: p.y + 0.15, z: pos.z }, yaw: Math.atan2(f.x, f.z) });
      }
      return;
    }
  }

  /** Build a plant now (commands that teleport there: no wait for the streaming). */
  prepare(p: Plant): void {
    p.hold = 12;
    if (!p.built && !p.building) this.buildSite(p);
    if (!p.built) this.ctx.tasks.flush(`gigafactory.build${p.id}`);
  }

  /** Distance (m) from LOCAL x / z to the plate's centre. */
  private plateDist(p: Plant, x: number, z: number): number {
    const P = p.layout.plate;
    p.toSite(x, z, _uv);
    const du = _uv.x - P.u, dv = _uv.y - P.v;
    return Math.sqrt(du * du + dv * dv);
  }

  /** Driving onto the plate (any speed) starts the build; you must leave it before it can start again. */
  private plateCheck(): void {
    const ctx = this.ctx;
    if (this.ride.active || ctx.game.mode !== 'car' || !ctx.vehicle.active || ctx.vehicle.state.exploded) return;
    const pos = ctx.vehicle.state.position;
    let on: Plant | null = null;
    for (const p of this.list) {
      if (!p.built || p.dist > 300 || this.isHaywire(p)) continue;
      const P = p.layout.plate;
      p.toSite(pos.x, pos.z, _uv);
      if (Math.abs(_uv.x - P.u) < P.len / 2 + 0.5 && Math.abs(_uv.y - P.v) < P.wid / 2 + 0.5 && pos.y - p.y < 3) {
        on = p;
        break;
      }
    }
    if (!on) {
      this.plateArmed = true;
      return;
    }
    if (!this.plateArmed || this.robots.holdingPlayer()) return;
    this.plateArmed = false;
    this.ride.start(on, this.order);
  }

  /** Car-mode F / INTERACT near the plate: start the build (puts you on the plate). */
  interact(): boolean {
    const p = this.nearPlate;
    if (!p || this.ride.active) return false;
    this.buildAt(p, this.order);
    return true;
  }

  /** Phone context button. */
  plateTarget(): boolean {
    return !!this.nearPlate && !this.ride.active;
  }

  useNow(): void {
    if (this.nearPlate) this.buildAt(this.nearPlate, this.order);
  }

  private buildAt(p: Plant, order: LineOrder | null): string {
    const ctx = this.ctx;
    if (ctx.game.mode !== 'car' || !ctx.vehicle.active) return 'error: drive a car first (car)';
    const P = p.layout.plate;
    p.toWorld(P.u, 0.1, P.v, _p);
    ctx.vehicle.reset({ position: { x: _p.x, y: _p.y, z: _p.z }, yaw: p.worldYaw(0) });
    this.plateArmed = false;
    return this.ride.start(p, order);
  }

  // ─────────────────────────────── IGigafactory ───────────────────────────────
  build(order?: LineOrder | null): string {
    const p = this.builtNear();
    if (!p || p.dist > 450) return 'error: no gigafactory nearby (giga go, then wait 3)';
    return this.buildAt(p, order === undefined ? this.order : order);
  }

  isHaywire(p: Plant): boolean {
    return !!this.hay.get(p)?.on;
  }

  haywire(onOrP: boolean | Plant, on?: boolean, cause = 'command'): string {
    if (typeof onOrP === 'boolean') {
      const p = this.builtNear();
      if (!p) return 'error: no gigafactory loaded nearby (giga go first)';
      this.setHaywire(p, onOrP, cause);
      return onOrP ? `HAYWIRE at ${p.name}: the robots are grabbing everything` : `${p.name} calmed down`;
    }
    this.setHaywire(onOrP, !!on, cause);
    return '';
  }

  private setHaywire(p: Plant, on: boolean, cause: string): void {
    let h = this.hay.get(p);
    if (!h) this.hay.set(p, (h = { on: false, t: 0, cause: '', hits: [] }));
    if (h.on === on) return;
    h.on = on;
    h.t = 0;
    h.cause = cause;
    const ctx = this.ctx;
    const S = this.line.state(p);
    const L = p.layout;
    p.toWorld((L.lineU0 + L.lineU1) / 2, 6, 0, _p);
    if (on) {
      this.stats.haywires++;
      if (this.ride.plant === p) this.ride.end(false);
      if (S) S.onEnd = (pl, def, color, x, y, z, yaw) => this.flyOff(pl, def, color, x, y, z, yaw);
      klaxon(ctx, _p);
      ctx.events.emit('toast', { text: '🚨 HAYWIRE — the robots are welding anything they can reach' });
      ctx.events.emit('bigMoment', { position: _p.clone(), score: 1.5, kind: 'gigafactory.haywire', radius: 80 });
      if (p.dist < 200) ctx.cameraRig.shake(0.3, 0.6);
    } else {
      this.robots.calm(p);
      if (S) {
        S.onEnd = null;
        S.speed = GIGA.lineSpeed;
      }
    }
    ctx.events.emit('gigafactory.haywire', { site: p.id, on, cause, position: _p.clone() });
  }

  /** D01 damage inside the plant: haywireDp within haywireWindow s → HAYWIRE. */
  hallHit(p: Plant, amount: number): void {
    let h = this.hay.get(p);
    if (!h) this.hay.set(p, (h = { on: false, t: 0, cause: '', hits: [] }));
    if (h.on) return;
    const now = this.time;
    h.hits.push(now, amount);
    let sum = 0;
    for (let i = h.hits.length - 2; i >= 0; i -= 2) {
      if (now - h.hits[i] > GIGA.haywireWindow) {
        h.hits.splice(0, i + 2);
        break;
      }
      sum += h.hits[i + 1];
    }
    if (sum >= GIGA.haywireDp) this.setHaywire(p, true, 'damage');
  }

  armBroken(p: Plant): void {
    this.hallHit(p, GIGA.haywireDp * 0.5);
  }

  /** HAYWIRE end of the line: the body flies off as a real car (if the live budget allows). */
  private flyOff(p: Plant, def: string, color: number, x: number, y: number, z: number, yaw: number): boolean {
    if (this.liveRoom() <= 0) return false;
    const f = this.spawnLive(def, x, y + 0.2, z, yaw, color);
    if (!f) return false;
    const S = this.line.state(p);
    const sp = (S?.speed ?? 3) * 1.6 + 4;
    p.dirToWorld(1, 0, _v).multiplyScalar(sp);
    _v.y = 4 + Math.random() * 3;
    f.body?.setLinvel(_v, true);
    f.body?.setAngvel({ x: (Math.random() - 0.5) * 2, y: (Math.random() - 0.5) * 2, z: (Math.random() - 0.5) * 2 }, true);
    return true;
  }

  // ─────────────────────────────── live bodies ───────────────────────────────
  liveRoom(silo = false): number {
    const low = this.ctx.quality.level === 'low';
    const cap = silo ? (low ? GIGA.siloLivePhone : GIGA.siloLive) : low ? GIGA.livePhone : GIGA.liveDesktop;
    let n = 0;
    for (const f of this.live) if (f.alive) n++;
    return cap - n;
  }

  /** A physics fleet car owned by the plant (HAYWIRE, the silo pour): LOCAL pose; colour hex or −1 = the def's. */
  spawnLive(def: string, x: number, y: number, z: number, yaw: number, color: number, _silo = false): FleetVehicle | null {
    const fleet = this.ctx.fleet;
    if (!fleet) return null;
    try {
      const h = fleet.spawn(def, { position: { x, y, z }, yaw }, { color: color >= 0 ? '#' + _c.setHex(color).getHexString() : undefined, ai: 'parked', physics: true });
      if (!h) return null;
      const f = h as FleetVehicle;
      this.live.push(f);
      return f;
    } catch (err) {
      reportError('[gigafactory] spawn failed', err);
      return null;
    }
  }

  heldPlayer(): boolean {
    return this.robots.holdingPlayer();
  }

  isHeld(f: FleetVehicle): boolean {
    return this.robots.holding(f);
  }

  // ─────────────────────────────── Frankencars ───────────────────────────────
  /** Two welding arms (+ any arm holding something within reach) fuse what they hold into a Frankencar. */
  fuse(p: Plant, a: Arm, b: Arm, arms: Arm[]): void {
    const ctx = this.ctx;
    const fleet = ctx.fleet;
    const held = [this.robots.takeHeld(a), this.robots.takeHeld(b)];
    for (const c of arms) {
      if (held.length >= 4 || c === a || c === b || c.mode !== 'hold' || !c.held) continue;
      const dx = c.tx - a.tx, dz = c.tz - a.tz;
      if (dx * dx + dz * dz < GIGA.weldReach * GIGA.weldReach) held.push(this.robots.takeHeld(c));
    }
    a.mode = b.mode = 'cool';
    a.t = b.t = 0;
    a.dur = b.dur = 1.5;
    const items = held.filter((h): h is NonNullable<typeof h> => !!h);
    if (!fleet || items.length < 2) {
      for (const h of items) this.dropHeld(h);
      return;
    }
    // what each body is (def id + colour); the player's car first (it becomes the base)
    items.sort((x, y) => (y.player ? 1 : 0) - (x.player ? 1 : 0));
    const pv = ctx.vehicle as unknown as PlayerVehicle;
    const parts: { def: string; color: string }[] = [];
    for (const h of items) {
      if (h.player) {
        const defId = (ctx.vehicle as { defId?: string | null }).defId;
        const build = ctx.vehicle.build;
        parts.push({ def: defId ?? MODEL_DEF[build?.model ?? 'coupe'] ?? 'sedan', color: build?.paint.color ?? '#ff7a6b' });
      } else if (h.f) parts.push({ def: h.f.def.id, color: '#' + _c.setHex(h.f.paintHex()).getHexString() });
    }
    const base = fleet.def(parts[0].def);
    if (!base) {
      for (const h of items) this.dropHeld(h);
      return;
    }
    const recipe: FrankenRecipe = { name: 'Frankencar', parts: [{ def: base.id, color: parts[0].color, x: 0, y: 0, z: 0, yaw: 0, roll: 0, pitch: 0 }] };
    for (let i = 1; i < parts.length; i++) {
      const d = fleet.def(parts[i].def);
      if (!d) continue;
      const w = weldPose(base, d, i);
      w.color = parts[i].color;
      recipe.parts.push(w);
    }
    const player0 = items.some((h) => h.player);
    const id = this.frankens.make(recipe, player0);
    // where: between the tool tips, under them
    p.toWorld((a.tx + b.tx) / 2, Math.min(a.ty, b.ty) - 1.6, (a.tz + b.tz) / 2, _p);
    const at = _p.clone();
    const player = items.some((h) => h.player);
    for (const h of items) {
      if (h.player) {
        if (pv.lock) pv.lockTo(null);
      } else if (h.f) {
        this.live.splice(this.live.indexOf(h.f), this.live.includes(h.f) ? 1 : 0);
        try {
          h.f.despawn();
        } catch {
          /* gone */
        }
      }
    }
    if (!id) return;
    if (player) {
      this.frankens.pending = id;
      const ctl = ctx.control as { becomeNow?(id: string): string };
      ctl.becomeNow?.('gigafactory.frankencar');
      const ch = (ctx.vehicle as unknown as PlayerVehicle).chassis;
      if (ch) ch.setTranslation({ x: at.x, y: at.y + 1, z: at.z }, true);
      ctx.game.slowMo(0.45, 1.5);
    } else {
      const f = this.spawnLive(id, at.x, at.y, at.z, p.worldYaw(Math.random() * 6.28), -1);
      if (f) {
        f.body?.setLinvel({ x: (Math.random() - 0.5) * 6, y: 3, z: (Math.random() - 0.5) * 6 }, true);
        if (p.dist < 120) ctx.game.slowMo(0.6, 0.8);
      }
    }
    // the weld: a shower of sparks, a flash, a crackle
    try {
      for (let k = 0; k < 6; k++) {
        _v.set(Math.random() - 0.5, 0.4 + Math.random(), Math.random() - 0.5).normalize();
        ctx.fx.sparks(at, _v, 1);
      }
      ctx.fx.flash?.(at.x, at.y + 1, at.z, 8, 0.35, 40);
      ctx.fx.smoke(at, 0.5);
    } catch {
      /* fx */
    }
    this.stats.welds++;
    const def = fleet.def(id);
    ctx.events.emit('toast', { text: `🧟 ${def?.name ?? 'FRANKENCAR'} — ${items.length} bodies welded${player ? ': it is YOURS (saved in recent builds)' : ''}` });
    ctx.events.emit('gigafactory.weld', { site: p.id, position: at, parts: items.length, player, defId: id });
    ctx.events.emit('bigMoment', { position: at.clone(), score: player ? 2 : 1.2, kind: 'gigafactory.weld', radius: 14 });
  }

  private dropHeld(h: { player: boolean; f: FleetVehicle | null }): void {
    if (h.player) {
      const pv = this.ctx.vehicle as unknown as PlayerVehicle;
      if (pv.lock) pv.lockTo(null);
    } else if (h.f?.alive) h.f.editorHold(false);
  }

  /** Spawn a Frankencar (fleet car) in front of the player. */
  frankencar(defs?: string[]): string | null {
    const id = this.frankens.random(defs ?? null);
    if (!id) return null;
    const f = this.focus;
    if (!f) return id;
    const st = this.ctx.vehicle.state;
    const fwd = this.ctx.vehicle.active ? st.forward : _n.set(0, 0, 1);
    const x = f.x + fwd.x * 12, z = f.z + fwd.z * 12;
    const y = groundAt(this.ctx, x, z) + 0.3;
    this.ctx.fleet?.spawn(id, { position: { x, y, z }, yaw: Math.atan2(fwd.x, fwd.z) + Math.PI / 2 }, { ai: 'parked', physics: true });
    return id;
  }

  /** Repaint the player's car (booths, spray arms). */
  paintPlayer(color: number): void {
    const v = this.ctx.vehicle as unknown as PlayerVehicle;
    if (!v.active) return;
    const vis = v.visual as unknown as { batch?: DefBatch; slot?: number } | null;
    if (vis && vis.batch && typeof vis.slot === 'number') {
      vis.batch.setColor(vis.slot, _c.setHex(color));
      return;
    }
    const b = this.ctx.vehicle.build;
    if (!b || b.body === 'cube') return;
    const nb = { ...b, paint: { ...b.paint, color: '#' + _c.setHex(color).getHexString() } };
    try {
      this.ctx.vehicle.applyBuild(nb);
    } catch {
      /* visual */
    }
  }

  /** A random original fleet def for a surprise build (no trailers, machines, bikes, karts, hidden). */
  surpriseDef(): string | null {
    const fleet = this.ctx.fleet;
    if (!fleet) return null;
    const pool = fleet.defs.filter((d) => !d.hidden && d.cls !== 'trailer' && d.cls !== 'machine' && d.cls !== 'bike' && !d.id.startsWith('franken'));
    return pool.length ? pool[Math.floor(Math.random() * pool.length)].id : null;
  }

  // ─────────────────────────────── restore ───────────────────────────────
  restore(): void {
    for (const p of this.list) {
      if (!p.built) continue;
      this.setHaywire(p, false, 'restore');
      this.breaks.restore(p);
    }
    for (const f of this.live) {
      try {
        if (f.alive) f.despawn();
      } catch {
        /* gone */
      }
    }
    this.live.length = 0;
  }

  /** LINE ORDER: the garage in "Factory order" mode; Drive = the order (and you are back on the plate, building). */
  openOrder(): void {
    const ctx = this.ctx;
    const g = ctx.garage as unknown as { openFactoryOrder?(cb: (o: { build: CarBuild; defId?: string; color?: string } | null) => void): void };
    if (!g.openFactoryOrder) return;
    const p = this.builtNear();
    const v = ctx.vehicle;
    const prevDef = (v as { defId?: string | null }).defId ?? null;
    const prevBuild = v.build ? cloneBuild(v.build) : null;
    const st = v.state;
    const back = { position: { x: st.position.x, y: st.position.y, z: st.position.z }, yaw: Math.atan2(st.forward.x, st.forward.z) };
    g.openFactoryOrder((o) => {
      if (o) this.order = o.defId ? { defId: o.defId, color: o.color } : { build: o.build };
      ctx.garage.close();
      const near = p && p.built && p.dist < 600;
      if (near) {
        const P = p.layout.plate;
        p.toWorld(P.u, 0.1, P.v, _p);
        back.position = { x: _p.x, y: _p.y, z: _p.z };
        back.yaw = p.worldYaw(0);
      }
      ctx.vehicle.despawn();
      if (prevBuild && !prevDef) ctx.vehicle.spawn(prevBuild, back);
      ctx.game.play();
      if (prevDef) {
        const ctl = ctx.control as { becomeNow?(id: string): string };
        ctl.becomeNow?.(`fleet.${prevDef}`);
        ctx.vehicle.reset(back);
      }
      if (o && near) this.buildAt(p, this.order);
      else if (o) ctx.events.emit('toast', { text: '📋 LINE ORDER placed: drive onto a gigafactory plate (giga go)' });
    });
  }

  openSilo(): string {
    const p = this.builtNear();
    if (!p) return 'error: no gigafactory loaded nearby (giga go first)';
    return this.breaks.openSilo(p);
  }

  command(line: string): string {
    return gigaCommand(this, line.trim().split(/\s+/).filter(Boolean));
  }

  stateJson(): Record<string, unknown> {
    const p = this.builtNear();
    const arms = p ? this.robots.arms(p) : null;
    return {
      site: p ? p.name : null,
      onLine: this.ride.active,
      station: this.ride.active ? this.ride.carSite(this.ride.plant!)?.kind ?? 'lift' : null,
      haywire: p ? this.isHaywire(p) : false,
      arms: arms ? arms.length : 0,
      armsBroken: arms ? arms.filter((a) => a.mode === 'dead').length : 0,
      siloCars: p ? this.line.siloCount(p) : 0,
      frankencars: this.frankens.made.length,
      live: this.live.length,
      ...this.stats,
    };
  }

  dispose(): void {
    for (const off of this.offs) off();
    this.offs.length = 0;
    this.ride.dispose();
    this.ctx.tasks.cancel('gigafactory.survey');
    this.ctx.tasks.cancel('gigafactory.towns');
    for (const p of [...this.list]) this.unbuild(p);
    this.line.dispose();
    this.robots.dispose();
    this.workers.dispose();
    this.breaks.dispose();
    if (this.ctx.gigafactory === this) this.ctx.gigafactory = undefined;
  }
}
