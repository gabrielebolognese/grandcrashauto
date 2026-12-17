import * as THREE from 'three';
import type { GameContext, HudButtonHandle } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import { blankHandoff } from '../../game/control/carPlayable';
import { reportError } from '../../core/debugOverlay';
import { warmMaterials } from '../../core/warm';
import { layoutCached } from '../towns/gen';
import type { FleetVehicleHandle } from '../fleet/types';
import { CONFIG } from '../../config';
import { YARD } from './config';
import { glowMaterial, groundAt, Site, slabMaterial, yardSolidMaterial } from './Site';
import { Stacks } from './Stacks';
import { Crusher } from './Crusher';
import { Shredder } from './Shredder';
import { Extras } from './Extras';
import { YardCrane } from './YardCrane';
import type { IScrapyards, ScrapyardSiteInfo, ScrapyardSiteSpec } from './types';
import { yardCommand } from './agent';

const _p = new THREE.Vector3();
const _uv = { x: 0, y: 0 };
const _rv = { x: 0, y: 0, z: 0 };

/**
 * T6-N01 · Scrapyards: the start city's huge yard (surveyed east of the city), one per S05 town (on `towns.loaded`,
 * beside the town, away from its main street), spawned yards. Sites stream (build ≤ 900 m through ctx.tasks, drop
 * > 1.4 km; column colliders within 420 m). Owns the shared slab pool (Stacks), the per-site crusher / shredder /
 * extras (tyre mountain, fuel drums, magnet crane).
 */
export class YardSystem implements FeatureSystem, IScrapyards {
  readonly name = 'scrapyard';
  readonly list: Site[] = [];
  readonly stacks: Stacks;
  readonly crusher: Crusher;
  readonly shredder: Shredder;
  readonly extras: Extras;
  readonly crane: YardCrane;
  private nextId = 1;
  private citySurveyed = false;
  private surveyJob = false;
  private readonly fleetNear: FleetVehicleHandle[] = [];
  private fleetT = 0;
  private readonly ho = blankHandoff();
  private offs: (() => void)[] = [];
  private warmed = false;
  readonly stats = { crushed: 0, shredded: 0, jammed: 0, cubed: 0 };
  /** The phone's context button (CRUSH / SHRED), set by index.ts. */
  button: HudButtonHandle | null = null;
  private useKind: 'crush' | 'shred' | null = null;
  private useSite: Site | null = null;
  private useT = 0;

  constructor(readonly ctx: GameContext) {
    this.stacks = new Stacks(ctx);
    this.crusher = new Crusher(this);
    this.shredder = new Shredder(this);
    this.extras = new Extras(this);
    this.crane = new YardCrane(this);
    ctx.scrapyards = this;
  }

  get sites(): readonly ScrapyardSiteInfo[] {
    return this.list;
  }

  init(): void {
    const ctx = this.ctx;
    this.stacks.init();
    this.crusher.init();
    this.shredder.init();
    this.extras.init();
    this.crane.init();
    // F in the car at a control box / the crane cab (chained: other features keep theirs)
    const prev = ctx.carInteract;
    ctx.carInteract = () => this.interact() || (prev ? prev() : false);
    this.offs.push(
      ctx.events.on('towns.loaded', ({ key }) => void ctx.tasks.enqueue('scrapyard.towns', () => this.townLoaded(key))),
      ctx.events.on('towns.unloaded', ({ key }) => {
        for (const s of [...this.list]) if (s.town === key) this.removeSite(s.id);
      }),
      ctx.events.on('damage.hit', ({ input }) => {
        if (input.source?.startsWith('scrapyard')) return;
        const k = input.kind;
        const fire = k === 'fire' || k === 'lava';
        if (!fire && k !== 'explosion' && k !== 'impact' && k !== 'crush' && k !== 'shake' && k !== 'beam') return;
        if (input.radius < 1.5 && !fire) return;
        for (const s of this.list) {
          if (!s.built) continue;
          const dx = input.position.x - s.position.x, dz = input.position.z - s.position.z;
          if (dx * dx + dz * dz > (s.radius + input.radius) ** 2) continue;
          if (!fire) this.stacks.blast(s, input.position.x, input.position.y, input.position.z, input.radius, Math.min(30, input.impulse || 10));
          this.extras.blast(s, input.position, input.radius, k);
        }
      }),
      ctx.events.on('physicsBudget.cleanup', () => this.restoreAll()),
      ctx.events.on('originShift', ({ delta }) => this.crane.originShift(delta.x, delta.z)),
    );
    const dmg = ctx.damage;
    if (dmg) this.offs.push(dmg.onRestore((o) => this.restoreAll(o?.near ?? null, o?.radius ?? 0)));
  }

  // ─────────────────────────────── sites ───────────────────────────────
  addSite(spec: ScrapyardSiteSpec): number {
    const o = this.ctx.origin.offset;
    const id = this.nextId++;
    const size = spec.size ?? 'town';
    const s = new Site(id, spec.name ?? (size === 'city' ? 'Scrapyard (city)' : `Scrapyard ${id}`), size, spec.seed ?? (id * 7919) >>> 0, spec.position.x + o.x, spec.position.z + o.z, spec.yaw);
    s.sync(this.ctx);
    this.list.push(s);
    return id;
  }

  removeSite(id: number): void {
    const i = this.list.findIndex((s) => s.id === id);
    if (i < 0) return;
    const s = this.list[i];
    this.unbuild(s);
    this.list.splice(i, 1);
  }

  byId(id: number): Site | null {
    return this.list.find((s) => s.id === id) ?? null;
  }

  nearest(p: THREE.Vector3): Site | null {
    let best: Site | null = null, bd = Infinity;
    for (const s of this.list) {
      s.sync(this.ctx);
      const d = s.position.distanceToSquared(p);
      if (d < bd) {
        bd = d;
        best = s;
      }
    }
    return best;
  }

  /** The built site whose fence (+ pad) contains LOCAL p. */
  siteAt(x: number, z: number, pad = 0): Site | null {
    for (const s of this.list) {
      if (!s.built) continue;
      s.toSite(x, z, _uv);
      if (Math.abs(_uv.x) < s.W / 2 + pad && Math.abs(_uv.y) < s.D / 2 + pad) return s;
    }
    return null;
  }

  get focus(): THREE.Vector3 | null {
    try {
      const a = this.ctx.control.active;
      const f = a?.focus;
      if (f) return f;
    } catch {
      /* control not ready */
    }
    return this.ctx.vehicle.active ? this.ctx.vehicle.state.position : null;
  }

  // ─────────────────────────────── city yard (survey east of the city) ───────────────────────────────
  /** Commands: make sure the city yard exists now (finish the survey at once). */
  ensureCity(): void {
    if (this.citySurveyed) return;
    this.surveyCity();
    this.ctx.tasks.flush('scrapyard.survey');
  }

  /** Rank flat, dry, road-free spots just east of the city bounds (ABSOLUTE samples, sliced). */
  private surveyCity(): void {
    if (this.surveyJob || this.citySurveyed) return;
    this.surveyJob = true;
    const ctx = this.ctx;
    const cb = CONFIG.world.cityBounds;
    const cands: { ax: number; az: number; score: number }[] = [];
    let i = 0;
    const xs: number[] = [], zs: number[] = [];
    for (let x = cb.maxX + 150; x <= cb.maxX + 470; x += 40) xs.push(x);
    for (let z = -300; z <= 160; z += 40) zs.push(z);
    const all: { ax: number; az: number }[] = [];
    for (const x of xs) for (const z of zs) all.push({ ax: x, az: z });
    let k = 0;
    ctx.tasks.enqueue('scrapyard.survey', () => {
      const o = ctx.origin.offset;
      // pass 1: flatness (+ a pull toward the city edge)
      for (let n = 0; n < 4 && i < all.length; n++, i++) {
        const c = all[i];
        let max = -Infinity, min = Infinity, wet = false;
        for (let a = 0; a <= 6; a++) {
          for (let b = 0; b <= 4; b++) {
            const x = c.ax - 130 + (260 * a) / 6 - o.x, z = c.az - 80 + (160 * b) / 4 - o.z;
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
        cands.push({ ax: c.ax, az: c.az, score: max - min + (c.ax - cb.maxX) / 160 + Math.abs(c.az + 60) / 300 });
      }
      if (i < all.length) return false;
      // pass 2: best first, the first one with no road through it wins
      if (k === 0) cands.sort((a, b) => a.score - b.score);
      while (k < cands.length) {
        const c = cands[k++];
        if (!this.roadIn(c.ax, c.az, 260, 160, 0)) {
          this.placeCity(c.ax, c.az);
          return true;
        }
        if (k % 3 === 0) return false;
      }
      this.placeCity(cands[0]?.ax ?? cb.maxX + 320, cands[0]?.az ?? -80);
      return true;
    });
  }

  private placeCity(ax: number, az: number): void {
    if (this.citySurveyed) return;
    this.citySurveyed = true;
    this.surveyJob = false;
    const o = this.ctx.origin.offset;
    this.addSite({ position: _p.set(ax - o.x, 0, az - o.z), yaw: 0, size: 'city', seed: 0x5c4a9, name: 'Scrapyard (city)' });
  }

  /** Any highway / road sample inside the rectangle (ABSOLUTE centre, W × D, yaw)? */
  private roadIn(ax: number, az: number, W: number, D: number, yaw: number, step = 9): boolean {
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

  // ─────────────────────────────── town yards ───────────────────────────────
  /** S05 town loaded: a yard beside it, across from its main street (perpendicular to the lots' long axis). */
  private townLoaded(key: string): boolean {
    if (this.list.some((s) => s.town === key)) return true;
    const L = layoutCached(key);
    if (!L || L.site.size !== 'town' || L.lots.length < 6) return true;
    // principal axis of the lots (the main street) and the farthest lot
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
    const ax = Math.cos(ang), az = Math.sin(ang); // along the street
    const px = -az, pz = ax; // across
    let across = 0, along = 0;
    for (const l of L.lots) {
      const dx = l.box.x - mx, dz = l.box.z - mz;
      across = Math.max(across, Math.abs(dx * px + dz * pz));
      along = Math.max(along, Math.abs(dx * ax + dz * az));
    }
    const o = this.ctx.origin.offset;
    let best: { x: number; z: number; yaw: number; score: number } | null = null;
    for (const side of [1, -1]) {
      for (const t of [0, -0.35, 0.35, -0.7, 0.7]) {
        const off = across + 70;
        const x = mx + px * off * side + ax * along * t, z = mz + pz * off * side + az * along * t;
        const yaw = Math.atan2(ax, az) + Math.PI / 2; // the aisle runs along the street
        let max = -Infinity, min = Infinity, wet = false;
        for (let a = -2; a <= 2; a++) {
          for (let b = -2; b <= 2; b++) {
            const sx = x + ax * a * 28 + px * b * 18 - o.x, sz = z + az * a * 28 + pz * b * 18 - o.z;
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
        if ((!best || score < best.score) && this.roadIn(x, z, 120, 80, yaw, 13)) score += 50;
        if (!best || score < best.score) best = { x, z, yaw, score };
      }
    }
    if (!best || best.score > 40) return true;
    const id = this.addSite({ position: _p.set(best.x - o.x, 0, best.z - o.z), yaw: best.yaw, size: 'town', seed: L.site.seed ^ 0x5c, name: `Scrapyard · ${L.site.name}` });
    const s = this.byId(id);
    if (s) s.town = key;
    return true;
  }

  // ─────────────────────────────── streaming ───────────────────────────────
  private stream(): void {
    const f = this.focus;
    if (!f) return;
    const Y = YARD;
    for (const s of this.list) {
      s.sync(this.ctx);
      const dx = f.x - s.position.x, dz = f.z - s.position.z;
      s.dist = Math.sqrt(dx * dx + dz * dz);
      if (!s.built && !s.building && s.dist < Y.buildR) this.build(s);
      else if (s.built && s.dist > Y.dropR) this.unbuild(s);
      if (s.built) {
        if (s.dist < Y.colNear) this.stacks.setColliders(s, true);
        else if (s.dist > Y.colFar) this.stacks.setColliders(s, false);
      }
    }
  }

  private build(s: Site): void {
    s.building = true;
    let step = 0;
    if (!this.warmed) {
      this.warmed = true;
      this.ctx.events.emit('perf.prewarm', { key: 'scrapyard' });
      try {
        warmMaterials(this.ctx, [
          { material: yardSolidMaterial(), shadow: true },
          { material: glowMaterial() },
          { material: slabMaterial(), instanced: 'color', shadow: true },
        ]);
      } catch {
        /* warm-up is best effort */
      }
    }
    this.ctx.tasks.enqueue(`scrapyard.build${s.id}`, () => {
      if (!this.list.includes(s)) return true;
      try {
        if (step === 0) s.survey(this.ctx);
        else if (step === 1) {
          const cap = this.stacks.pool?.capacity ?? 0;
          const want = s.size === 'city' ? Math.min(560, cap * 0.62) : s.size === 'town' ? Math.min(200, cap * 0.24) : 10;
          s.buildMeshes(this.ctx, Math.max(0, Math.min(Math.floor(want), this.stacks.freeSlots - 24)));
        } else if (step === 2) {
          s.built = true;
          this.stacks.fill(s);
        } else {
          const root = s.root!;
          this.ctx.engine.scene.add(root);
          if (!s.full) {
            s.building = false;
            return true;
          }
          const o = this.ctx.origin.offset;
          const r = s.radius + 8;
          s.staticId = this.ctx.colliders.addStatic('scrapyard', { minX: s.ax - r, maxX: s.ax + r, minY: s.y - 20, maxY: s.y + 30, minZ: s.az - r, maxZ: s.az + r }, () => s.buildColliders(this.ctx));
          const L = s.layout!;
          const sh = s.toWorld(L.shredder.u, 0, L.shredder.v, _p);
          const sr = 30;
          s.shredStaticId = this.ctx.colliders.addStatic('scrapyard', { minX: sh.x + o.x - sr, maxX: sh.x + o.x + sr, minY: s.y - 5, maxY: s.y + 20, minZ: sh.z + o.z - sr, maxZ: sh.z + o.z + sr }, () => (this.shredder.broken(s) ? [] : s.buildShredderColliders(this.ctx)));
          this.crusher.siteBuilt(s);
          this.shredder.siteBuilt(s);
          this.extras.siteBuilt(s);
          this.crane.siteBuilt(s);
          s.building = false;
          return true;
        }
      } catch (err) {
        reportError(`[scrapyard] build ${s.name} failed`, err);
        s.building = false;
        return true;
      }
      step++;
      return false;
    });
  }

  private unbuild(s: Site): void {
    this.ctx.tasks.cancel(`scrapyard.build${s.id}`);
    s.building = false;
    if (!s.built && !s.root) return;
    if (s.full) {
      this.crusher.siteGone(s);
      this.shredder.siteGone(s);
      this.extras.siteGone(s);
      this.crane.siteGone(s);
    }
    this.stacks.clear(s);
    if (s.staticId >= 0) this.ctx.colliders.remove(s.staticId);
    if (s.shredStaticId >= 0) this.ctx.colliders.remove(s.shredStaticId);
    s.staticId = s.shredStaticId = -1;
    if (s.root) {
      s.root.removeFromParent();
      s.root.traverse((o) => {
        const m = o as THREE.Mesh;
        if ((o as THREE.InstancedMesh).isInstancedMesh) (o as THREE.InstancedMesh).dispose(); // shared unit box stays
        else if (m.isMesh) m.geometry.dispose();
      });
    }
    s.root = null;
    s.shredMesh = null;
    s.moving = null;
    s.built = false;
    s.layout = null;
  }

  /** Re-rack every built site's stacks (D01 restoreAll, cleanup) + the shredder / drums. */
  restoreAll(near: THREE.Vector3 | null = null, radius = 0): void {
    for (const s of this.list) {
      if (!s.built) continue;
      if (near) {
        const dx = near.x - s.position.x, dz = near.z - s.position.z;
        if (dx * dx + dz * dz > (s.radius + radius) ** 2) continue;
      }
      this.stacks.restack(s);
      if (!s.full) continue;
      this.shredder.restore(s);
      this.extras.restore(s);
    }
  }

  // ─────────────────────────────── per frame ───────────────────────────────
  fixedUpdate(dt: number): void {
    this.crane.fixedUpdate(dt);
  }

  postStep(): void {
    this.stacks.postStep();
    this.crane.postStep();
  }

  update(dt: number, alpha: number): void {
    const ctx = this.ctx;
    if (!this.citySurveyed && ctx.game.state === 'driving') this.surveyCity();
    this.stream();
    this.stacks.update(dt, alpha);
    // who is hitting the towers: the player, fleet cars (every 0.1 s)
    const st = ctx.game.state;
    if (st === 'driving') this.hitTests(dt);
    this.crusher.update(dt);
    this.shredder.update(dt);
    this.extras.update(dt);
    this.crane.update(dt, alpha);
  }

  uiUpdate(realDt: number): void {
    this.crane.camera(realDt);
    this.useT -= realDt;
    if (this.useT > 0) return;
    this.useT = 0.2;
    const f = this.focus;
    let kind: 'crush' | 'shred' | null = null;
    let site: Site | null = null;
    if (f && this.ctx.game.state === 'driving') {
      site = this.crusher.nearAny(f);
      if (site) kind = 'crush';
      else {
        site = this.shredder.nearAny(f);
        if (site) kind = 'shred';
      }
    }
    if (kind !== this.useKind && this.button) {
      this.button.setLabel(kind === 'shred' ? 'SHRED' : 'CRUSH');
      this.button.setIcon(kind === 'shred' ? '⚙️' : '🗜️');
    }
    this.useKind = kind;
    this.useSite = site;
  }

  useTarget(): 'crush' | 'shred' | null {
    return this.useKind;
  }

  /** The phone button: run the crusher / toggle the shredder whose box is in reach. */
  useNow(): void {
    const s = this.useSite;
    if (!s) return;
    if (this.useKind === 'crush') this.crusher.runAt(s);
    else if (this.useKind === 'shred') this.shredder.toggleAt(s);
  }

  private hitTests(dt: number): void {
    const ctx = this.ctx;
    const Y = YARD;
    const f = this.focus;
    if (!f) return;
    const site = this.siteAt(f.x, f.z, 30);
    if (!site) return;
    // the player
    let vx = 0, vz = 0, r = 0.8, x = f.x, y = f.y, z = f.z;
    if (ctx.game.mode === 'car' && ctx.vehicle.active) {
      const s = ctx.vehicle.state;
      vx = s.velocity.x;
      vz = s.velocity.z;
      x = s.position.x;
      y = s.position.y + 0.6;
      z = s.position.z;
      r = 1.4;
    } else {
      try {
        ctx.control.active.handoff(this.ho);
        vx = this.ho.velocity.x;
        vz = this.ho.velocity.z;
      } catch {
        /* no playable */
      }
    }
    this.stacks.hit(site, x, y, z, vx, vz, r, Y.hitSpeed, true);
    this.stacks.hitHeap(site, x, y, z, vx, vz, r, Y.hitSpeed + 3);
    // fleet cars driving / flying into the stacks
    this.fleetT -= dt;
    if (this.fleetT > 0 || !ctx.fleet) return;
    this.fleetT = 0.1;
    ctx.fleet.near(site.position, site.radius, this.fleetNear);
    for (const h of this.fleetNear) {
      const b = h.body;
      if (!b || !h.alive || b.isSleeping()) continue;
      const v = b.linvel(_rv);
      if (v.x * v.x + v.z * v.z < Y.hitSpeed * Y.hitSpeed) continue;
      this.stacks.hit(site, h.position.x, h.position.y + 0.6, h.position.z, v.x, v.z, 1.4, Y.hitSpeed, false);
    }
    this.fleetNear.length = 0;
  }

  /** Car-mode F / INTERACT: a control box or the crane cab within reach. */
  interact(): boolean {
    if (!this.ctx.vehicle.active) return false;
    const p = this.ctx.vehicle.state.position;
    return this.crusher.interact(p) || this.shredder.interact(p) || this.crane.interact(p);
  }

  // ─────────────────────────────── API ───────────────────────────────
  topple(siteId: number, col?: number): number {
    const s = this.byId(siteId);
    if (!s || !s.built) return 0;
    if (col !== undefined) return this.toppleCol(s, col) ? 1 : 0;
    let n = 0;
    for (let i = 0; i < s.cols.length; i++) if (this.toppleCol(s, i)) n++;
    return n;
  }

  /** Shove one column from the aisle side, low down (commands, god menu, the crane). */
  toppleCol(s: Site, i: number): boolean {
    const c = s.cols[i];
    if (!c || c.n <= 0) return false;
    const sv = c.v === 0 ? 1 : Math.sign(c.v);
    // a hit closing from the aisle side, along the aisle: the column folds along the canyon
    const vu = 6 * (Math.random() < 0.5 ? 1 : -1), vv = 4 * sv;
    s.toWorld(c.u - vu * 0.08, 0, c.v - vv * 0.08, _q);
    const vx = vu * s.c + vv * s.s, vz = -vu * s.s + vv * s.c;
    return this.stacks.hit(s, _q.x, s.y + 0.6 + Math.random() * c.n * 0.3, _q.z, vx, vz, 0.5, 0, false) > 0;
  }

  crush(): string {
    return this.crusher.crushPlayerNow();
  }

  shred(on: boolean): void {
    this.shredder.setAll(on);
  }

  command(line: string): string {
    return yardCommand(this, line.trim().split(/\s+/).filter(Boolean), line);
  }

  stateJson(): Record<string, unknown> {
    return {
      sites: this.list.length,
      built: this.list.filter((s) => s.built).length,
      slabs: this.stacks.pool?.count ?? 0,
      physical: this.stacks.physical,
      crushed: this.stats.crushed,
      shredded: this.stats.shredded,
      jammed: this.stats.jammed,
      cubed: this.ctx.vehicle.build?.body === 'cube',
      topples: this.stacks.stats.topples,
    };
  }

  dispose(): void {
    for (const off of this.offs) off();
    this.offs.length = 0;
    this.ctx.tasks.cancel('scrapyard.survey');
    this.ctx.tasks.cancel('scrapyard.towns');
    for (const s of [...this.list]) this.unbuild(s);
    this.crusher.dispose();
    this.shredder.dispose();
    this.extras.dispose();
    this.crane.dispose();
    this.stacks.dispose();
    if (this.ctx.scrapyards === this) this.ctx.scrapyards = undefined;
  }
}

const _q = new THREE.Vector3();
