import * as THREE from 'three';
import { reportError } from '../../core/debugOverlay';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import { DAMAGE } from '../damage/config';
import { INTERIOR_GLOW } from '../damage/facadeMaterial';
import type { DamageHit, DestructiblePart } from '../damage/types';
import type { SliderCtx } from '../damage/DamageSystem';
import { CITY } from './config';
import { ChunkMesh } from './ChunkMesh';
import { RoofMesh } from './RoofMesh';
import { DustWall } from './DustWall';
import { LiveBuilding, PendingHit, resistOf, type LiveHost } from './LiveBuilding';
import { LotRec, type SetRec } from './lots';
import { citySet } from './cityset';
import type { DebrisOpts } from '../../fx/GpuDebris';
import type { BuildingSetSpec, CityDamageStats, ICityDamage, SectionLike } from './types';
import { len3, len2 } from '../../core/math';

const PENDING_CAP = 512;
const _p = new THREE.Vector3();
const _p2 = new THREE.Vector3();
const _wave: DebrisOpts = { position: new THREE.Vector3(), velocity: new THREE.Vector3(), count: 0, speed: 0, spread: 1, size: 0.1, kind: 'glass' };

/**
 * D02 · Destructible cities. Registers every building lot of every registered set with D01 (one oriented box, hp ∞,
 * one part per slab); a hit that would break something swaps the lot for a LiveBuilding (instances only, ≤ 1.5 ms),
 * hides the generator's instances and its lot collider; hits are queued (positions ABSOLUTE) and re-evaluated per
 * chunk a frame later; a failing slab pancakes the floors above into a rubble pile with a rolling dust wall. Budgets
 * by quality (live buildings, chunk instances): the oldest settled live building is baked to ruin when room is
 * needed; a strong hit with no room left brings the building down at once. D01 restore puts everything back.
 */
export class CityDamage implements ICityDamage, FeatureSystem, LiveHost {
  readonly name = 'citydamage';
  readonly stats: CityDamageStats = { live: 0, chunks: 0, collapsed: 0, ruins: 0, registered: 0, activations: 0 };
  /** The main chunk mesh (world facade); sets with their own material get theirs in `meshes`. */
  readonly chunks: ChunkMesh;
  private meshes = new Map<THREE.Material, ChunkMesh>();
  readonly roofs: RoofMesh;
  readonly dust: DustWall;
  /** Game clock (s), advanced by fixed steps. */
  clock = 0;
  private sets = new Map<string, SetRec>();
  private live: LiveBuilding[] = [];
  private pool: LiveBuilding[] = [];
  private pending: PendingHit[] = [];
  private nPending = 0;
  private offs: (() => void)[] = [];
  private ready = false;
  private cityTries = 0;
  /** Intact lots hit so hard there is no point in a live phase (nukes past the live budget): rubble at ≤ N / frame. */
  private ruinQ: LotRec[] = [];
  private pendActs = 0;
  /** Office paper still drifting out of the dust after a building is down: ax, az, y, height, until, timer. */
  private paperJobs = new Float64Array(8 * 6);

  constructor(readonly ctx: GameContext) {
    this.chunks = new ChunkMesh(ctx);
    this.roofs = new RoofMesh(ctx);
    this.dust = new DustWall(ctx);
    for (let i = 0; i < PENDING_CAP; i++) this.pending.push(new PendingHit());
  }

  // ─────────────────────────────── lifecycle ───────────────────────────────
  init(): void {
    this.chunks.init();
    this.roofs.init();
    this.dust.init();
    // the three roots move together with the origin; roofs share the chunk mesh's root-relative frame
    this.roofs.root.position.copy(this.chunks.root.position);
    const ev = this.ctx.events;
    this.offs.push(
      ev.on('qualityChanged', () => {
        const sh = !!this.ctx.quality.current.shadows;
        this.chunks.setShadows(sh);
        for (const m of this.meshes.values()) m.setShadows(sh);
        this.roofs.setShadows(sh);
      }),
    );
    const dmg = this.ctx.damage;
    if (dmg) this.offs.push(dmg.onRestore((o) => this.onRestoreAll(o)));
    this.ready = true;
    this.tryCity();
  }

  /** Register the start city (the world hook may arrive after us in init order: retry a few frames). */
  private tryCity(): void {
    if (this.sets.has('city') || this.cityTries > 120) return;
    this.cityTries++;
    if (!this.ctx.damage) return;
    try {
      const spec = citySet(this.ctx);
      if (spec && spec.lots.length) this.registerSet(spec);
    } catch (err) {
      reportError('[citydamage] city registration failed', err);
      this.cityTries = 1e9;
    }
  }

  dispose(): void {
    for (const off of this.offs) off();
    this.offs.length = 0;
    for (const s of [...this.sets.values()]) this.unregisterSet(s);
    this.chunks.dispose();
    for (const m of this.meshes.values()) m.dispose();
    this.meshes.clear();
    this.roofs.dispose();
    this.dust.dispose();
    this.ready = false;
  }

  // ─────────────────────────────── registry ───────────────────────────────
  registerSet(spec: BuildingSetSpec): () => void {
    const dmg = this.ctx.damage;
    if (!dmg || !spec?.name) return () => {};
    const prev = this.sets.get(spec.name);
    if (prev) this.unregisterSet(prev);
    const set: SetRec = { spec, name: spec.name, lots: new Map() };
    this.sets.set(spec.name, set);
    const o = this.ctx.origin.offset;
    for (const ls of spec.lots) {
      if (!ls || !ls.sections?.length) continue;
      let lot: LotRec;
      try {
        lot = new LotRec(set, ls, o.x, o.z);
      } catch (err) {
        reportError(`[citydamage] lot ${spec.name}/${ls.id} failed`, err);
        continue;
      }
      const H = lot.top;
      const parts: DestructiblePart[] = [];
      for (let j = 0; j < lot.nSlabs; j++) {
        const a = lot.slabY[j], b = lot.slabY[j + 1];
        parts.push({ offset: new THREE.Vector3(0, (a + b) / 2 - H / 2, 0), half: new THREE.Vector3(lot.w / 2, Math.max(0.1, (b - a) / 2), lot.d / 2), hp: Infinity });
      }
      lot.handle = dmg.register({
        kind: 'building',
        material: lot.material,
        center: _p.set(lot.ax - o.x, lot.y + H / 2, lot.az - o.z),
        half: new THREE.Vector3(lot.w / 2, H / 2, lot.d / 2),
        yaw: lot.yaw,
        hp: Infinity,
        height: H,
        parts,
        owner: lot,
        // X01 already lists the start city's lots as targets ('buildings' source): no duplicates in lock cycling
        noTarget: spec.name === 'city',
        onHit: (_h, hit) => this.onHit(lot, hit),
        onRestore: () => this.restoreLot(lot),
      });
      set.lots.set(lot.id, lot);
      this.stats.registered++;
    }
    return () => {
      if (this.sets.get(spec.name) === set) this.unregisterSet(set);
    };
  }

  private unregisterSet(set: SetRec): void {
    for (const lot of set.lots.values()) {
      if (lot.live || lot.ruined) this.restoreLot(lot);
      lot.handle?.unregister();
      lot.handle = null;
      this.stats.registered--;
    }
    set.lots.clear();
    this.sets.delete(set.name);
  }

  lotOf(set: string, id: number): LotRec | null {
    return this.sets.get(set)?.lots.get(id) ?? null;
  }

  /** Every registered lot (agent commands; allocates). */
  lots(): LotRec[] {
    const out: LotRec[] = [];
    for (const s of this.sets.values()) for (const l of s.lots.values()) out.push(l);
    return out;
  }

  // ─────────────────────────────── hits ───────────────────────────────
  /** D01 onHit: copy what we need (the hit is reused), decide activation, queue. */
  private onHit(lot: LotRec, hit: DamageHit): void {
    if (!this.ready || lot.ruined) return;
    const inp = hit.input;
    const kind = inp.kind;
    const exSl = kind === 'explosion' ? (this.ctx as SliderCtx).physicsSliders?.values?.explosion : undefined;
    const exP = typeof exSl === 'number' && Number.isFinite(exSl) ? Math.max(0, exSl) : 1;
    const power = (Number.isFinite(DAMAGE.powerScale) ? Math.max(0, DAMAGE.powerScale) : 1) * exP;
    const kScale = (DAMAGE.kindScale as Record<string, number>)[kind] ?? 1;
    const base = (inp.damage ?? Math.max(0, inp.impulse) * kScale) * power * (kind === 'bullet' ? Math.max(0, CITY.bulletK) : 1);
    if (!(base > 0)) return;
    const direct = inp.target === lot.handle || (inp.collider !== undefined && this.isOurs(lot, inp.collider));
    const f = direct ? 1 : Math.max(0, hit.falloff);
    // the strongest chunk damage this hit could do (most fragile chunk material of the lot)
    const frag = lot.fragile === 2 ? resistOf('glass', kind) : lot.fragile === 1 ? resistOf('brick', kind) : resistOf('concrete', kind);
    const est = base * f * Math.max(frag, resistOf('concrete', kind));
    if (!lot.live) {
      if (lot.ruinQueued) return;
      const hp = CITY.hp;
      const minHp = lot.fragile === 2 ? Math.min(hp.storefront, hp.glass) : lot.fragile === 1 ? hp.brick : hp.concrete;
      if (est < minHp || (kind !== 'explosion' && est < CITY.activateDp)) {
        // nothing would break yet: stay one cheap instance, but sustained fire adds up
        lot.acc += est;
        if (lot.acc < Math.max(minHp, CITY.activateDp)) return;
      }
      lot.acc = 0;
      // a nuke's city: past the live budget, obliterated buildings go straight to rubble (rate-limited)
      const full = this.live.length + this.pendActs >= Math.max(1, CITY.live[this.level] ?? 6) || this.nPending >= PENDING_CAP;
      if (full && !lot.pendingAct && est >= Math.min(CITY.overkill, this.nPending >= PENDING_CAP ? CITY.hp.core : Infinity)) {
        lot.ruinQueued = true;
        this.ruinQ.push(lot);
        return;
      }
      if (this.nPending >= PENDING_CAP) return;
      if (!lot.pendingAct) {
        lot.pendingAct = true;
        this.pendActs++;
      }
    }
    if (this.nPending >= PENDING_CAP) return;
    const p = this.pending[this.nPending++];
    const o = this.ctx.origin.offset;
    p.lot = lot;
    p.ax = inp.position.x + o.x;
    p.y = inp.position.y;
    p.az = inp.position.z + o.z;
    p.radius = Math.max(0, inp.radius) * (exP !== 1 ? Math.cbrt(exP) : 1);
    p.base = base;
    p.impulse = Math.max(0, inp.impulse) * power;
    p.kind = kind;
    p.inner = Math.max(0, inp.innerRadius ?? 0);
    p.mode = inp.falloff === 'smooth' ? 1 : inp.falloff === 'none' ? 2 : 0;
    const d = inp.dir;
    const dl = d ? len3(d.x, d.y, d.z) : 0;
    p.hasDir = dl > 1e-6;
    p.dx = p.hasDir ? d!.x / dl : 0;
    p.dy = p.hasDir ? d!.y / dl : 0;
    p.dz = p.hasDir ? d!.z / dl : 0;
    p.len = inp.length !== undefined && inp.length > 0 && p.hasDir ? inp.length : 0;
    p.direct = direct;
    p.part = inp.part ?? -1;
    p.hot = est;
    p.car = false;
    if (inp.source === 'vehicle' && kind === 'impact') {
      const pv = (this.ctx.vehicle as unknown as { preVelocity?: THREE.Vector3 }).preVelocity;
      if (pv) {
        p.car = true;
        p.cvx = pv.x;
        p.cvy = pv.y;
        p.cvz = pv.z;
      }
    }
  }

  /** The car broke through: give it back part of its pre-impact speed so it drives into the hole. */
  private punchThrough(p: PendingHit): void {
    const ch = this.ctx.vehicle?.chassis;
    if (!ch || !this.ctx.vehicle.active) return;
    const k = Math.max(0, Math.min(1, CITY.punch));
    const tx = p.cvx * k, tz = p.cvz * k;
    try {
      const lv = ch.linvel();
      if (lv.x * lv.x + lv.z * lv.z >= tx * tx + tz * tz) return;
      ch.setLinvel({ x: tx, y: lv.y, z: tz }, true);
    } catch {
      /* body gone */
    }
  }

  private isOurs(lot: LotRec, collider: number): boolean {
    const tag = this.ctx.physics.tagOf(collider);
    return !!tag && tag.kind === 'building' && tag.id === lot.id;
  }

  private processPending(): void {
    let kept = 0;
    let acts = 0;
    const maxActs = Math.max(1, CITY.activationsPerFrame);
    for (let k = 0; k < this.nPending; k++) {
      const p = this.pending[k];
      const lot = p.lot;
      if (!lot || lot.ruined) {
        if (lot?.pendingAct) {
          lot.pendingAct = false;
          if (this.pendActs > 0) this.pendActs--;
        }
        continue;
      }
      if (!lot.live) {
        if (acts >= maxActs) {
          // spread a big blast's city over a few frames
          if (kept !== k) {
            const t = this.pending[kept];
            this.pending[kept] = p;
            this.pending[k] = t;
          }
          kept++;
          continue;
        }
        acts++;
        if (lot.pendingAct) {
          lot.pendingAct = false;
          if (this.pendActs > 0) this.pendActs--;
        }
        if (!this.activateLot(lot)) {
          // no room: a strong hit brings it down at once (dust + rubble), a weak one is lost
          if (p.hot >= CITY.hp.core) this.ruinLot(lot, true);
          continue;
        }
      }
      try {
        const broken = lot.live!.applyHit(p, this.clock);
        if (broken > 0 && p.car) this.punchThrough(p);
      } catch (err) {
        reportError('[citydamage] hit failed', err);
      }
    }
    for (let k = kept; k < this.nPending; k++) this.pending[k].lot = null;
    this.nPending = kept;
  }

  private processRuins(): void {
    const n = Math.max(1, CITY.ruinsPerFrame);
    let done = 0;
    while (this.ruinQ.length && done < n) {
      const lot = this.ruinQ.shift()!;
      lot.ruinQueued = false;
      if (lot.ruined || lot.live) continue;
      this.ruinLot(lot, true);
      done++;
    }
  }

  // ─────────────────────────────── activation / ruin / restore ───────────────────────────────
  private get level(): string {
    return this.ctx.quality?.level ?? 'medium';
  }

  /** The chunk mesh a set draws with (its own material → its own mesh, made on first use). */
  private meshFor(lot: LotRec): ChunkMesh {
    const m = lot.set.spec.material;
    if (!m) return this.chunks;
    let cm = this.meshes.get(m);
    if (!cm) {
      cm = new ChunkMesh(this.ctx, 2600, m);
      try {
        cm.init();
      } catch (err) {
        reportError('[citydamage] set material mesh failed', err);
        return this.chunks;
      }
      this.meshes.set(m, cm);
    }
    return cm;
  }

  /** FR-0027: what a take left broken (film log, once at its end). */
  broken(): { name: string; x: number; z: number; floors: number; of: number; down: boolean }[] {
    const out: { name: string; x: number; z: number; floors: number; of: number; down: boolean }[] = [];
    for (const set of this.sets.values())
      for (const lot of set.lots.values()) {
        if (!lot.ruined && !lot.live) continue;
        let gone = lot.nSlabs;
        if (lot.live && !lot.ruined) {
          gone = 0;
          for (let j = 0; j < lot.nSlabs; j++) if (!lot.live.slabStanding(j)) gone++;
        }
        out.push({ name: `${set.name} #${lot.id}`, x: Math.round(lot.ax), z: Math.round(lot.az), floors: gone, of: lot.nSlabs, down: gone >= lot.nSlabs });
      }
    return out;
  }

  /** Chunk instances in use over every mesh (the quality budget). */
  private get chunksUsed(): number {
    let n = this.chunks.used;
    for (const m of this.meshes.values()) n += m.used;
    return n;
  }

  activateLot(lot: LotRec): boolean {
    if (lot.live) return true;
    if (lot.ruined || !this.chunks.mesh) return false;
    const cm = this.meshFor(lot);
    const maxLive = Math.max(1, CITY.live[this.level] ?? 6);
    const maxChunks = Math.max(100, CITY.chunks[this.level] ?? 2500);
    const need = Math.max(1, lot.nChunks || 400);
    let guard = 0;
    while ((this.live.length >= maxLive || this.chunksUsed + need > maxChunks) && guard++ < 16) {
      const v = this.pickVictim();
      if (!v) return false;
      this.ruinLot(v.lot, false);
    }
    let slot0 = cm.alloc(need);
    while (slot0 < 0 && guard++ < 16) {
      const v = this.pickVictim();
      if (!v) break;
      this.ruinLot(v.lot, false);
      slot0 = cm.alloc(need);
    }
    if (slot0 < 0) return false;
    const nr = Math.min(16, lot.roofs.length + lot.tanks.length);
    const rSlot0 = nr > 0 ? this.roofs.alloc(nr) : -1;
    const b = this.pool.pop() ?? new LiveBuilding(this);
    b.cap = need;
    try {
      b.build(lot, cm, slot0, rSlot0, this.clock);
    } catch (err) {
      reportError('[citydamage] activation failed', err);
      b.release();
      this.pool.push(b);
      return false;
    }
    lot.live = b;
    this.live.push(b);
    if (lot.pendingAct) {
      lot.pendingAct = false;
      if (this.pendActs > 0) this.pendActs--;
    }
    try {
      lot.set.spec.hide(lot.id, true);
    } catch (err) {
      reportError('[citydamage] hide failed', err);
    }
    this.lotCollider(lot)?.setEnabled(false);
    this.stats.activations++;
    const o = this.ctx.origin.offset;
    this.ctx.events.emit('citydamage.activated', { set: lot.set.name, lot: lot.id, position: _p.set(lot.ax - o.x, lot.y, lot.az - o.z), height: lot.top });
    return true;
  }

  /** The oldest settled (not collapsing) live building, farther ones first. */
  private pickVictim(): LiveBuilding | null {
    const cam = this.ctx.engine.camera.position;
    const o = this.ctx.origin.offset;
    let best: LiveBuilding | null = null, bestS = -Infinity;
    for (const b of this.live) {
      if (b.collapsing) continue;
      const dist = len2(b.lot.ax - o.x - cam.x, b.lot.az - o.z - cam.z);
      const s = this.clock - b.lastHitT + dist / 40;
      if (s > bestS) {
        bestS = s;
        best = b;
      }
    }
    return best;
  }

  private lotCollider(lot: LotRec) {
    if (lot.lotCol === undefined) {
      try {
        lot.lotCol = lot.set.spec.collider?.(lot.id) ?? null;
      } catch {
        lot.lotCol = null;
      }
    }
    const c = lot.lotCol;
    if (c && !this.ctx.physics.world.colliders.contains(c.handle)) {
      lot.lotCol = undefined;
      return null;
    }
    return c;
  }

  private freeLive(lot: LotRec): void {
    const b = lot.live;
    if (!b) return;
    b.release();
    const i = this.live.indexOf(b);
    if (i >= 0) this.live.splice(i, 1);
    this.pool.push(b);
    lot.live = null;
  }

  /** LiveHost: the collapse reached the ground. */
  buildingDown(b: LiveBuilding): void {
    this.stats.collapsed++;
    const lot = b.lot;
    this.ruinLot(lot, true);
    this.groundImpact(lot);
    if (lot.top >= CITY.director.minH) this.moment(lot, 0, null, lot.y);
  }

  /** The mass hitting the ground: neighbours' fronts take a 'crush' hit, the camera a big shake. */
  private groundImpact(lot: LotRec): void {
    const o = this.ctx.origin.offset;
    const cx = lot.ax - o.x, cz = lot.az - o.z;
    const R = 0.5 * len2(lot.w, lot.d);
    const I = CITY.impact;
    try {
      this.ctx.damage?.apply({
        position: _p.set(cx, lot.y + 2, cz), radius: R * I.r, impulse: I.base + lot.top / Math.max(1, I.perH), kind: 'crush',
        source: 'citydamage.collapse', sourceRef: lot,
      });
    } catch (err) {
      reportError('[citydamage] ground impact failed', err);
    }
    const cam = this.ctx.engine.camera.position;
    const d = len3(cam.x - cx, cam.y - lot.y, cam.z - cz);
    const reach = Math.max(120, lot.top * 4);
    if (d < reach) {
      try {
        this.ctx.cameraRig.shake(Math.min(1, 0.3 + lot.top / 150) * (1 - d / reach), 1.2);
      } catch {
        /* rig */
      }
    }
    this.ctx.events.emit('vibrate', { pattern: [120, 60, 240] });
  }

  /** Rubble only (original hidden, no colliders, pile): a collapse's end, a budget bake or an instant collapse. */
  ruinLot(lot: LotRec, dramatic: boolean): void {
    if (lot.ruined) return;
    const o = this.ctx.origin.offset;
    const cx = lot.ax - o.x, cz = lot.az - o.z;
    this.freeLive(lot);
    lot.ruined = true;
    try {
      lot.set.spec.hide(lot.id, true);
    } catch {
      /* generator gone */
    }
    this.lotCollider(lot)?.setEnabled(false);
    const R = CITY.rubble;
    const dmg = this.ctx.damage;
    const height = Math.min(R.hMax, Math.max(R.hMin, lot.top * R.hK));
    try {
      dmg?.rubble.addPile({ center: _p.set(cx, lot.y, cz), halfX: (lot.w / 2) * R.foot, halfZ: (lot.d / 2) * R.foot, height, yaw: lot.yaw, look: 'concrete', color: lot.wall, smoke: R.smoke });
    } catch (err) {
      reportError('[citydamage] rubble failed', err);
    }
    if (dramatic) {
      this.dustWall(lot);
      if (lot.top >= CITY.paperMinH) this.addPaper(lot);
    }
    this.stats.ruins++;
    this.ctx.events.emit('citydamage.down', { set: lot.set.name, lot: lot.id, position: _p.set(cx, lot.y, cz), height: lot.top });
    const h = lot.handle;
    if (h && !h.dead) {
      try {
        h.kill();
      } catch (err) {
        reportError('[citydamage] kill failed', err);
      }
    }
  }

  /** The ground dust wall: grows to `grow` × the footprint radius in `time` s, billows, a shock ring, debris. */
  private dustWall(lot: LotRec): void {
    const o = this.ctx.origin.offset;
    const cx = lot.ax - o.x, cz = lot.az - o.z;
    const R = 0.5 * len2(lot.w, lot.d);
    const D = CITY.dust;
    const lvl = this.level;
    const n = lvl === 'low' ? 14 : lvl === 'medium' ? 24 : 36;
    // reach (grow - 1) R further in `time` s with drag 0.55: v0 ≈ dist × k / (1 - e^-k t)
    const dist = Math.max(1, (D.grow - 1) * R);
    const k = 0.55;
    const v0 = (dist * k) / (1 - Math.exp(-k * Math.max(0.5, D.time)));
    const big = Math.min(2.2, 0.8 + lot.top / 60);
    this.dust.ring(cx, lot.y + 2, cz, R, n, v0, R * 0.45 * big, R * 1.15 * big, 9 + Math.random() * 3, 0.85, lot.y, 0.4);
    this.dust.ring(cx, lot.y + Math.min(30, lot.top * 0.3), cz, R * 0.6, Math.round(n * 0.4), v0 * 0.35, R * 0.6 * big, R * 1.5 * big, 11, 0.7, lot.y, 2.5);
    try {
      this.ctx.fx.dust(_p.set(cx, lot.y + 1, cz), 2);
      this.ctx.fx.smoke(_p.set(cx, lot.y + 2, cz), 2);
    } catch {
      /* fx */
    }
    // F02 shock ring (small tier) when it exists
    const sw = (this.ctx.features as unknown as Record<string, { spawn?: (o: Record<string, unknown>) => number } | undefined>).shockwave;
    try {
      sw?.spawn?.({ position: _p.set(cx, lot.y + 0.5, cz), tier: 'small', source: 'citydamage' });
    } catch {
      /* optional */
    }
    // a few big chunks tumble out of the dust
    try {
      this.ctx.damage?.debris.burst(_p2.set(cx, lot.y + 2, cz), { count: Math.min(8, 3 + Math.round(lot.top / 15)), size: 1.2, look: 'concrete', color: lot.wall, speed: 9 });
    } catch {
      /* pool */
    }
    // Z06: the dust wall pushes a wave of grit and glass out across the street (GPU fragments, the glass glitters for
    // a minute) and every shard already lying round the block hops once more
    const fx = this.ctx.fx;
    if (fx.debris) {
      const q = Math.max(0.35, this.ctx.quality.current.particleScale);
      const g = _wave;
      const spokes = lvl === 'low' ? 6 : 10;
      for (let i = 0; i < spokes; i++) {
        const a = (i / spokes) * 6.2832 + Math.random() * 0.4;
        const ca = Math.cos(a), sa = Math.sin(a);
        g.position.set(cx + ca * R * 0.9, lot.y + 1.5, cz + sa * R * 0.9);
        g.velocity!.set(ca * v0 * 0.45, 1.5, sa * v0 * 0.45);
        g.floorY = lot.y;
        g.radius = R * 0.35;
        g.kind = 'concrete';
        g.color = lot.wall;
        g.count = Math.round(Math.min(90, 20 + lot.top * 0.6) * q);
        g.speed = 4;
        g.spread = 0.5;
        g.size = 0.4;
        fx.debris(g);
        g.kind = 'glass';
        g.color = undefined;
        g.count = Math.round(Math.min(140, 30 + lot.top) * q);
        g.size = 0.12;
        fx.debris(g);
      }
      _p.set(cx, lot.y + 0.5, cz);
      fx.rearmDebris?.(_p, R * 2.5 + 30, 10);
    }
  }

  private addPaper(lot: LotRec): void {
    const J = this.paperJobs;
    let slot = 0, oldest = Infinity;
    for (let i = 0; i < 8; i++) {
      if (J[i * 6 + 4] < oldest) {
        oldest = J[i * 6 + 4];
        slot = i;
      }
    }
    const o = slot * 6;
    J[o] = lot.ax;
    J[o + 1] = lot.az;
    J[o + 2] = lot.y;
    J[o + 3] = lot.top;
    J[o + 4] = this.clock + CITY.paperTime * 0.7;
    J[o + 5] = 0;
  }

  private updatePaper(dt: number): void {
    const fx = this.ctx.fx;
    if (!fx.debrisBurst) return;
    const J = this.paperJobs;
    const off = this.ctx.origin.offset;
    for (let i = 0; i < 8; i++) {
      const o = i * 6;
      if (J[o + 4] <= this.clock) continue;
      J[o + 5] -= dt;
      if (J[o + 5] > 0) continue;
      J[o + 5] = 0.6 + Math.random() * 0.5;
      const a = Math.random() * 6.283, r = 6 + Math.random() * 14;
      _p.set(J[o] - off.x + Math.cos(a) * r, J[o + 2] + 4 + Math.random() * Math.min(40, J[o + 3] * 0.4), J[o + 1] - off.z + Math.sin(a) * r);
      _p2.set(Math.cos(a) * 2, 2 + Math.random() * 2, Math.sin(a) * 2);
      try {
        fx.debrisBurst({ position: _p, velocity: _p2, count: 28, size: 0.3, kind: 'paper' });
      } catch {
        /* fx */
      }
    }
  }

  restoreLot(lot: LotRec): void {
    const wasRuined = lot.ruined;
    lot.acc = 0;
    this.freeLive(lot);
    if (wasRuined) {
      lot.ruined = false;
      const o = this.ctx.origin.offset;
      try {
        this.ctx.damage?.rubble.removeNear(_p.set(lot.ax - o.x, lot.y, lot.az - o.z), 0.1);
      } catch {
        /* rubble */
      }
    }
    try {
      lot.set.spec.hide(lot.id, false);
    } catch {
      /* generator gone */
    }
    this.lotCollider(lot)?.setEnabled(true);
  }

  private onRestoreAll(o?: { near?: THREE.Vector3; radius?: number }): void {
    const near = o?.near;
    const r2 = (o?.radius ?? Infinity) ** 2;
    const off = this.ctx.origin.offset;
    for (const set of this.sets.values())
      for (const lot of set.lots.values()) {
        if (!lot.live && !lot.ruined) continue;
        if (near) {
          const dx = lot.ax - off.x - near.x, dz = lot.az - off.z - near.z;
          if (dx * dx + dz * dz > r2) continue;
        }
        this.restoreLot(lot);
      }
    if (!near) {
      this.dust.clear();
      this.paperJobs.fill(0);
      for (let k = 0; k < this.nPending; k++) {
        const l = this.pending[k].lot;
        if (l) l.pendingAct = false;
        this.pending[k].lot = null;
      }
      this.nPending = 0;
      this.pendActs = 0;
      for (const l of this.ruinQ) l.ruinQueued = false;
      this.ruinQ.length = 0;
    }
  }

  // ─────────────────────────────── ICityDamage ───────────────────────────────
  activate(set: string, lotId: number): boolean {
    const lot = this.lotOf(set, lotId);
    return lot ? this.activateLot(lot) : false;
  }

  // T8 hook (T8-N04): the hero tears an intact lot out WITH the ground (Groundbreaker draws it on his slab). Hidden,
  // collider off, handle killed silently, `ruined` without a rubble pile: D01's restore brings it back like a ruin.
  takeLot(set: string, lotId: number): LotRec | null {
    const lot = this.lotOf(set, lotId);
    if (!lot || lot.live || lot.ruined || lot.pendingAct || lot.ruinQueued) return null;
    lot.ruined = true;
    try {
      lot.set.spec.hide(lot.id, true);
    } catch {
      /* generator gone */
    }
    this.lotCollider(lot)?.setEnabled(false);
    try {
      if (lot.handle && !lot.handle.dead) lot.handle.kill(undefined, { silent: true });
    } catch {
      /* handle */
    }
    return lot;
  }

  collapse(set: string, lotId: number, slab?: number): void {
    const lot = this.lotOf(set, lotId);
    if (!lot || lot.ruined) return;
    if (!lot.live && !this.activateLot(lot)) {
      this.ruinLot(lot, true);
      return;
    }
    const b = lot.live!;
    if (b.collapsing) return;
    const k = slab === undefined || !Number.isFinite(slab) ? Math.floor(lot.nSlabs / 3) : Math.max(0, Math.min(lot.nSlabs - 1, Math.round(slab)));
    this.startCollapse(b, k);
  }

  private startCollapse(b: LiveBuilding, k: number): void {
    // D03: an unbalanced failure of a tall block topples over (hinged fall, dominoes) instead of pancaking
    const d03 = this.ctx.collapse as unknown as { toppleBuilding?: (b: LiveBuilding, k: number) => boolean } | undefined;
    if (d03?.toppleBuilding && !b.collapsing) {
      let took = false;
      try {
        took = d03.toppleBuilding(b, k);
      } catch (err) {
        reportError('[citydamage] topple hand-off failed', err);
        if (b.toppling) b.cancelTopple();
      }
      if (took) {
        const lot = b.lot;
        const o = this.ctx.origin.offset;
        this.ctx.events.emit('citydamage.collapse', { set: lot.set.name, lot: lot.id, position: _p.set(lot.ax - o.x, lot.y + lot.slabY[k], lot.az - o.z), height: lot.top, lean: true });
        this.ctx.events.emit('vibrate', { pattern: [60, 40, 120, 40, 200] });
        return;
      }
    }
    b.startCollapse(k, this.clock);
    const lot = b.lot;
    const o = this.ctx.origin.offset;
    this.ctx.events.emit('citydamage.collapse', { set: lot.set.name, lot: lot.id, position: _p.set(lot.ax - o.x, lot.y + lot.slabY[k], lot.az - o.z), height: lot.top, lean: b.unbalanced });
    this.ctx.events.emit('vibrate', { pattern: [60, 40, 120, 40, 200] });
    // F03 director (+ F08 auto slow-mo for big towers): an anticipation lens holds on the falling block (subject =
    // its top) until it lands (buildingDown / stackLanded send the impact beat); ETA = a dry run of the pancake
    if (b.collapsing && b.hasStack && lot.top >= CITY.director.minH) {
      b.predictDown(this.eta);
      this.moment(lot, Math.max(0.2, this.eta.t), b.subject, lot.y);
    }
  }

  private eta = { t: 0, groundHit: false };

  /** LiveHost (D03): a toppled block shattered on the ground. Counts as a collapse; no stump left → rubble. */
  toppleDown(b: LiveBuilding): void {
    this.stats.collapsed++;
    const lot = b.lot;
    if (b.stumpTop < 0) {
      this.ruinLot(lot, true);
      return;
    }
    const o = this.ctx.origin.offset;
    this.ctx.events.emit('citydamage.down', { set: lot.set.name, lot: lot.id, position: _p.set(lot.ax - o.x, lot.y, lot.az - o.z), height: lot.top });
    b.supportDirty = true;
  }

  /**
   * D03 sweeps: is there still something solid of this D01 owner within r of LOCAL p? null = not one of our lots.
   * Intact lots: their box; live ones: any standing chunk; ruined: nothing.
   */
  solidAt(owner: unknown, p: THREE.Vector3, r: number): boolean | null {
    if (!(owner instanceof LotRec)) return null;
    if (owner.ruined) return false;
    if (owner.live) return owner.live.solidNear(p, r);
    return true;
  }

  /** LiveHost: the falling block is all crushed, a stump still stands (impact beat at the crush front). */
  stackLanded(b: LiveBuilding): void {
    if (b.lot.top >= CITY.director.minH) this.moment(b.lot, 0, null, b.lot.y + b.crushY);
  }

  /**
   * bigMoment for F03 / F08 (duck-typed listeners): eta > 0 = predicted landing (anticipation, the lens looks between
   * the base and `subject`), 0 = the landing itself. radius frames the whole tower from the lens (dist ≈ 25 + 1.2 R).
   */
  private moment(lot: LotRec, eta: number, subject: THREE.Object3D | null, y: number): void {
    const o = this.ctx.origin.offset;
    const D = CITY.director;
    const radius = Math.max(15, (lot.top * 0.85 - 25) / 1.2, 0.65 * len2(lot.w, lot.d));
    try {
      this.ctx.events.emit('bigMoment', {
        position: _p.set(lot.ax - o.x, y, lot.az - o.z),
        score: Math.min(D.maxScore, D.score + lot.top / Math.max(1, D.perH)),
        kind: 'collapse',
        radius,
        ...(eta > 0 ? { predictedAt: eta, subject } : {}),
      });
    } catch (err) {
      reportError('[citydamage] bigMoment failed', err);
    }
  }

  slabs(set: string, lotId: number): number {
    return this.lotOf(set, lotId)?.nSlabs ?? 0;
  }

  private secTmp: SectionLike = { cx: 0, cz: 0, y: 0, w: 1, h: 1, d: 1, yaw: 0, style: 0, color: 0, accent: 0, seed: 0, floorH: 3, baseOff: 0, groundH: 0, lit: 0 };

  forEachSection(center: THREE.Vector3, radius: number, fn: (set: string, lotId: number, s: SectionLike, i: number, live: boolean) => void): void {
    const o = this.ctx.origin.offset;
    const ax = center.x + o.x, az = center.z + o.z;
    const t = this.secTmp;
    for (const set of this.sets.values())
      for (const lot of set.lots.values()) {
        if (lot.ruined) continue;
        const rr = radius + 0.5 * len2(lot.w, lot.d);
        if ((lot.ax - ax) ** 2 + (lot.az - az) ** 2 > rr * rr) continue;
        for (let i = 0; i < lot.secs.length; i++) {
          const s = lot.secs[i];
          t.cx = s.ax - o.x;
          t.cz = s.az - o.z;
          t.y = s.y;
          t.w = s.w;
          t.h = s.h;
          t.d = s.d;
          t.yaw = s.yaw;
          t.style = s.style;
          t.color = s.color;
          t.accent = s.accent;
          t.seed = s.seed;
          t.floorH = s.floorH;
          t.baseOff = s.baseOff;
          t.groundH = s.groundH;
          t.lit = s.lit;
          t.tower = s.tower === 1;
          fn(set.name, lot.id, t, i, !!lot.live);
        }
      }
  }

  // ─────────────────────────────── loop ───────────────────────────────
  fixedUpdate(dt: number): void {
    if (!this.ready) return;
    this.clock += dt;
    for (let i = this.live.length - 1; i >= 0; i--) {
      const b = this.live[i];
      if (!b) continue;
      try {
        if (b.collapsing) b.stepCollapse(dt, this.clock);
        else if (b.supportDirty) {
          b.supportDirty = false;
          const k = b.failingSlab();
          if (k >= 0) this.startCollapse(b, k);
        }
      } catch (err) {
        reportError('[citydamage] collapse step failed', err);
        b.collapsing = false;
      }
    }
  }

  /** ?city=blast nearest floor 2 power 40 (deep link / smoke): runs `city <that>` once, 1.5 s after driving starts. */
  private bootCmd: string | null = typeof location !== 'undefined' ? new URLSearchParams(location.search).get('city') : null;
  private bootT = 0;
  private bootCommand(realDt: number): void {
    if (!this.bootCmd || this.ctx.game.state !== 'driving') return;
    this.bootT += Math.min(0.1, realDt || 0);
    if (this.bootT < 1.5) return;
    const c = this.bootCmd;
    this.bootCmd = null;
    try {
      const cmds = this.ctx.commands;
      // city sub-commands first (blast / collapse are also global commands), then any other command, else city …
      const SUBS = ['blast', 'boom', 'hit', 'collapse', 'drop', 'fell', 'activate', 'list', 'stats', 'restore'];
      const line = c.split(';').map((x) => {
        const w0 = (x.trim().split(/\s+/)[0] ?? '').toLowerCase();
        return SUBS.includes(w0) || !(w0 === 'wait' || cmds.has(w0)) ? 'city ' + x.trim() : x;
      }).join(';');
      // warn level: deep links are for filming / smoke runs, their result must show up in captured logs
      console.warn('[citydamage] deep link:', line, '→', cmds.run(line));
      this.bootStatsAt = this.clock + 12;
    } catch (err) {
      console.error('[citydamage] boot command failed', err);
    }
  }

  private bootStatsAt = 0;

  uiUpdate(realDt: number): void {
    if (this.bootCmd) this.bootCommand(realDt);
    if (this.bootStatsAt > 0 && this.clock >= this.bootStatsAt) {
      this.bootStatsAt = 0;
      const s = this.stats;
      console.warn(`[citydamage] deep link +12 s: live ${s.live}, chunks ${s.chunks}, collapsed ${s.collapsed}, ruins ${s.ruins}, activations ${s.activations}, piles ${this.ctx.damage?.stats.piles ?? 0}, dust ${this.dust.active}, colliders ${this.ctx.physics.world?.colliders.len?.() ?? -1}`);
    }
  }

  update(dt: number, alpha: number): void {
    if (!this.ready) return;
    if (!this.sets.has('city') && this.cityTries <= 120) this.tryCity();
    if (this.nPending > 0) this.processPending();
    if (this.ruinQ.length) this.processRuins();
    for (let i = this.live.length - 1; i >= 0; i--) {
      try {
        this.live[i]?.frame(alpha, this.clock, dt);
      } catch (err) {
        reportError('[citydamage] frame failed', err);
      }
    }
    this.dust.update(dt);
    this.updatePaper(dt);
    this.updateTiers(dt);
    const g = CITY.interiorGlow;
    INTERIOR_GLOW.value = Number.isFinite(g) ? Math.max(0, g) : 1;
    this.rebaseIfFar();
    this.chunks.flush();
    for (const m of this.meshes.values()) m.flush();
    this.roofs.flush();
    const st = this.stats;
    st.live = this.live.length;
    st.chunks = this.chunksUsed;
  }

  private tierT = 0;
  private tierS = new Float32Array(64);

  /**
   * Collider tiers (every CITY.colliders.every s): the `near` nearest live buildings to the player (distance to the
   * footprint, the current exact ones get `margin` m of hysteresis), every collapsing one and every one hit in the
   * last `hot` s keep exact colliders (holes open); the rest get one cuboid per standing layer.
   */
  private updateTiers(dt: number): void {
    const C = CITY.colliders;
    this.tierT -= dt;
    if (this.tierT > 0 || !this.live.length) return;
    this.tierT = Math.max(0.05, C.every);
    const f = this.ctx.control?.active?.focus ?? this.ctx.engine.camera.position;
    const o = this.ctx.origin.offset;
    const fx = f.x + o.x, fz = f.z + o.z;
    const n = Math.min(this.live.length, this.tierS.length);
    const S = this.tierS;
    for (let i = 0; i < n; i++) {
      const b = this.live[i], l = b.lot;
      const dx = fx - l.ax, dz = fz - l.az;
      const lx = l.cos * dx - l.sin * dz, lz = l.sin * dx + l.cos * dz;
      const ex = Math.max(0, Math.abs(lx) - l.w / 2), ez = Math.max(0, Math.abs(lz) - l.d / 2);
      S[i] = len2(ex, ez) - (b.detailed ? Math.max(0, C.margin) : 0);
    }
    const near = Math.max(0, C.near[this.level] ?? 2);
    for (let i = 0; i < n; i++) {
      const b = this.live[i];
      let rank = 0;
      for (let j = 0; j < n; j++) if (S[j] < S[i] || (S[j] === S[i] && j < i)) rank++;
      const want = rank < near || b.collapsing || this.clock - b.lastHitT < C.hot;
      if (want !== b.detailed) {
        try {
          b.setDetailed(want);
        } catch (err) {
          reportError('[citydamage] collider tier failed', err);
        }
      }
    }
  }

  /** The roots drift with the floating origin: past 4 km, move them back to 0 and rewrite the live matrices. */
  private rebaseIfFar(): void {
    for (const cm of this.meshes.values()) {
      const p = cm.root.position;
      if (Math.abs(p.x) < 4000 && Math.abs(p.z) < 4000) continue;
      const dx = p.x, dz = p.z;
      cm.rootAbsX -= dx;
      cm.rootAbsZ -= dz;
      for (const b of this.live) if (b.cm === cm) b.rebaseChunks(dx, dz);
      p.set(0, 0, 0);
    }
    const r = this.chunks.root.position;
    if (Math.abs(r.x) < 4000 && Math.abs(r.z) < 4000) return;
    const dx = r.x, dz = r.z;
    this.chunks.rootAbsX -= dx;
    this.chunks.rootAbsZ -= dz;
    // every root-relative position moves by +(dx, dz) when the root goes back to 0 (roofs share this frame)
    for (const b of this.live) {
      if (b.cm === this.chunks) b.rebaseChunks(dx, dz);
      b.rebaseRoofs(dx, dz);
    }
    r.set(0, 0, 0);
    this.roofs.root.position.set(0, 0, 0);
    this.dust.root.position.set(0, 0, 0);
    this.dust.clear();
  }
}
