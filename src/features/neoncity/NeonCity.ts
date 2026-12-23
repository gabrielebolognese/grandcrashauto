import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { CONFIG } from '../../config';
import { reportError } from '../../core/debugOverlay';
import { G, groups, RAPIER } from '../../core/Physics';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import type { LotSpec, SectionLike } from '../citydamage/types';
import { NEON_UNIFORMS } from '../../terrain/neon/shader';
import { NEON_DISTRICT_COLORS } from '../../terrain/neon/kit';
import { NC } from './config';
import { CellClient } from './CellClient';
import { SkylineRenderer } from './Skyline';
import type { CorridorQuery } from '../../highway/net/corridors';
import { routeMissesJob, warmRegionJob } from '../structures/warmRegion';
import { CELL, cellKey, genCell, K_NEEDLE, K_RING, K_SLAB, K_TWIST, K_ZIG, latticeMismatch, metrosNear, type Metro, type TowerCell } from './gen';
import { createNeonFacadeMaterial, KIND_FAR, NC_UNIFORMS } from './materials';
import { F_DOWN, F_HIDDEN, lin, TowerRenderer, type TowerDraw } from './Towers';
import { Ways } from './Ways';
import { Billboards } from './Billboards';
import { Pixels } from './Pixels';
import { Holograms, type HoloKind } from './Holograms';
import { NeonGlitch } from '../biome-neon/glitch';
import { Power } from './Power';
import { Drones } from './Drones';
import { Columns } from './Columns';
import { RealCars } from './RealCars';

declare module '../../core/events' {
  interface GameEvents {
    /** B27: something flew through a hologram creature (LOCAL point). */
    hologramHit: { kind: 'koi' | 'jellyfish' | 'dancer'; position: THREE.Vector3 };
    /** B27: a holographic billboard burst into pixels (LOCAL centre, width m). */
    'neoncity.billboard': { position: THREE.Vector3; width: number };
    /** B27: the power went out (LOCAL centre, max radius m; total = the whole city, the reactor is down). */
    blackout: { position: THREE.Vector3; radius: number; total: boolean };
  }
}

/** One generated cell of the active metropolis + its runtime state. */
export interface CellRec extends TowerDraw {
  key: number;
  /** Unique per session: lot ids = serial × 4096 + tower index (collider tags, D02 lots). */
  serial: number;
  /** Collider handles per tower (null = none). */
  cols: (number[] | null)[];
  /** D02 set (unregister) while registered. */
  d02: (() => void) | null;
  setName: string;
  /** Any tower collider built (cheap "has physics" test). */
  live: boolean;
}

const QUAL: Record<string, { draw: number; near: number; col: number; streaks: number }> = {
  low: { draw: 3000, near: 800, col: 900, streaks: 512 },
  medium: { draw: 5000, near: 1200, col: 1200, streaks: 1024 },
  high: { draw: 8000, near: 1800, col: 1500, streaks: 2048 },
};

const _q = new THREE.Quaternion();
const _e = new THREE.Euler();
const _hull = new Float32Array(64 * 3);

/**
 * B27 · Neon metropolis system (feature `neoncity`, postVehicle). Picks the metropolis around the focus (W02 site
 * centres of the B27 biome: src/features/neoncity/gen.ts), generates its 1 km cells in a sliced background job,
 * draws the towers (TowerRenderer) and the expressways + light-trail traffic (Ways), rebuilds instances when the
 * camera moved / turned enough, keeps static colliders around the focus (towers ≤ 1.5 km, decks ≤ 600 m), registers
 * the box-like towers with D02 per cell (neon facade chunk material, so fractured chunks keep glowing edges), keeps
 * their destruction until a world restore.
 */
export class NeonCity implements FeatureSystem {
  readonly name = 'neoncity';
  metro: Metro | null = null;
  readonly cells = new Map<number, CellRec>();
  readonly towers: TowerRenderer;
  readonly ways: Ways;
  readonly billboards: Billboards;
  readonly pixels: Pixels;
  readonly holograms: Holograms;
  readonly glitch: NeonGlitch;
  readonly power: Power;
  readonly drones: Drones;
  readonly columns: Columns;
  readonly cars: RealCars;
  /** B27-b: cells + skyline summaries off the main thread; the far skyline beyond the tower draw radius. */
  readonly cellClient = new CellClient();
  readonly skyline: SkylineRenderer;
  facade: THREE.MeshStandardMaterial | null = null;
  /** Seconds in the city until the next automatic drone show. */
  private showT = 40;
  private prevFocus = new THREE.Vector3(NaN, 0, 0);
  /** Towers drawn after the last rebuild, cells generated / pending. */
  drawn = 0;
  pending = 0;
  /** Towers destroyed (D02 down / D03 fallen) and standing (generated) — status. */
  towersDown = 0;
  private serial = 1;
  private queue: number[] = [];
  /** ASK-T5-mxr4ft9z: cells ensureCells found provisional (cold highway routes): the job does them first. */
  private urgent: number[] = [];
  private jobOn = false;
  private metroT = 0;
  private colT = 0;
  private rebuildT = 0;
  private dirty = true;
  private lastCam = new THREE.Vector3(1e9, 0, 0);
  private lastQuat = new THREE.Quaternion();
  private lastFocus = new THREE.Vector3(1e9, 0, 0);
  private offs: (() => void)[] = [];
  private bySet = new Map<string, CellRec>();
  private warned = false;
  /** Set by index.ts: called every update (holograms, power, …). */
  onUpdate: ((dt: number) => void) | null = null;

  constructor(readonly ctx: GameContext) {
    this.towers = new TowerRenderer(ctx);
    this.ways = new Ways(ctx);
    this.billboards = new Billboards(ctx);
    this.pixels = new Pixels(ctx);
    this.holograms = new Holograms(ctx);
    this.glitch = new NeonGlitch(ctx);
    this.power = new Power(ctx);
    this.drones = new Drones(ctx);
    this.columns = new Columns(ctx);
    this.cars = new RealCars(ctx, this.ways);
    this.skyline = new SkylineRenderer(ctx, this.cellClient);
    this.columns.removeCols = (c, q) => this.removeCols(c, q);
    this.columns.onDown = () => {
      this.towersDown++;
      this.dirty = true;
    };
    this.billboards.pixels = this.pixels;
    this.power.onPlant = (dead) => this.onPlant(dead);
    this.power.onSub = (site) => this.onSub(site.ax, site.az);
  }

  // ─────────────────────────────── lifecycle ───────────────────────────────

  init(): void {
    // the beat: B23's realm clock (it runs wherever the neon sky is up, which is here too)
    NC_UNIFORMS.uBeat = NEON_UNIFORMS.uNeonBeat;
    this.towers.init();
    this.ways.init();
    this.billboards.init();
    this.pixels.init();
    this.holograms.init();
    this.glitch.init();
    this.power.init();
    this.drones.init();
    this.columns.init();
    this.cars.init();
    try {
      this.skyline.init(this.towers.materials()[KIND_FAR]);
    } catch (err) {
      reportError('[neoncity] skyline failed', err);
    }
    try {
      this.facade = createNeonFacadeMaterial();
    } catch (err) {
      reportError('[neoncity] neon facade failed', err);
      this.facade = null;
    }
    const warm: { material: THREE.Material; instanced?: true | 'color'; geometry?: THREE.BufferGeometry }[] = [];
    const mats = this.towers.materials();
    for (let k = 0; k < mats.length; k++) warm.push({ material: mats[k], instanced: 'color', geometry: this.towers.meshes[k].geometry });
    for (const m of this.ways.materials()) warm.push({ material: m, instanced: 'color', geometry: this.ways.deckGeometry() ?? undefined });
    const bbm = this.billboards.material();
    if (bbm && this.billboards.mesh) warm.push({ material: bbm, instanced: 'color', geometry: this.billboards.mesh.geometry });
    const pxm = this.pixels.material();
    const pxg = this.pixels.geometry();
    if (pxm && pxg) warm.push({ material: pxm, instanced: true, geometry: pxg });
    for (const h of this.holograms.materials()) warm.push({ material: h.material, geometry: h.geometry });
    const dm = this.drones.material();
    const dg = this.drones.geometry();
    if (dm && dg) warm.push({ material: dm, instanced: true, geometry: dg });
    for (const w of this.columns.warmItems()) warm.push(w);
    const cm = this.cars.material();
    if (cm && this.cars.mesh) warm.push({ material: cm, instanced: 'color', geometry: this.cars.mesh.geometry });
    warmMaterials(this.ctx, warm);
    const ev = this.ctx.events;
    this.offs.push(
      ev.on('qualityChanged', ({ governed }) => {
        if (governed) return; // T1 hook (Z10): keyed on the level, which governed steps keep
        this.towers.setQuality(this.ctx.quality.level);
        this.skyline.markDirty();
        this.ways.setStreakCount(this.q().streaks);
        this.dirty = true;
      }),
      ev.on('originShift', ({ delta }) => {
        this.dirty = true;
        this.skyline.markDirty();
        this.columns.shift(delta.x, delta.z);
        this.ways.shift(delta.x, delta.z);
      }),
      ev.on('blast', (e) => this.onBlast(e.position, e.radius)),
      ev.on('citydamage.down', (e) => {
        const c = this.bySet.get(e.set);
        if (!c) return;
        const q = e.lot % 4096;
        if (q >= 0 && q < c.cell.n && !(c.flags[q] & F_DOWN)) {
          c.flags[q] |= F_DOWN;
          this.towersDown++;
          this.dirty = true;
        }
      }),
    );
    const dmg = this.ctx.damage;
    if (dmg) this.offs.push(dmg.onRestore((o) => (o && 'near' in o && o.near ? undefined : this.restoreAll())));
  }

  private readonly qOut = { draw: 0, near: 0, col: 0, streaks: 0 };
  /** Radii / counts for the current quality (reused object: read it, don't keep it). */
  private q(): { draw: number; near: number; col: number; streaks: number } {
    const base = QUAL[this.ctx.quality.level] ?? QUAL.high;
    const o = this.qOut;
    o.draw = base.draw * Math.max(0.2, NC.drawMul);
    o.near = base.near * Math.max(0.2, NC.drawMul);
    o.col = base.col;
    o.streaks = Math.min(base.streaks, NC.streaks);
    return o;
  }

  /** Focus (controlled thing, else camera), ABSOLUTE. */
  focusAbs(out: THREE.Vector3): THREE.Vector3 {
    const f = this.ctx.control?.active?.focus ?? this.ctx.engine.camera.position;
    const o = this.ctx.origin.offset;
    return out.set(f.x + o.x, f.y, f.z + o.z);
  }

  // ─────────────────────────────── per frame ───────────────────────────────

  update(dt: number): void {
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    const f = this.focusAbs(_f);
    const jump = (f.x - this.lastFocus.x) ** 2 + (f.z - this.lastFocus.z) ** 2 > 400 * 400;
    this.lastFocus.copy(f);
    // which metropolis (W02 lookups are memoized: cheap after the first call)
    this.metroT -= dt;
    if (this.metroT <= 0 || jump) {
      this.metroT = 1;
      this.pickMetro(f.x, f.z);
    }
    const m = this.metro;
    const cam = ctx.engine.camera;
    // per-frame uniforms
    const el = ctx.engine.renderer.domElement;
    NC_UNIFORMS.uPxAngle.value = ((cam.fov * Math.PI) / 180) / Math.max(200, el.height || 720);
    NC_UNIFORMS.uEdgeW.value = NC.edgeW;
    NC_UNIFORMS.uWinK.value = NC.windows;
    NC_UNIFORMS.uGlowK.value = NC.glow;
    NC_UNIFORMS.uSurge.value = Math.max(0, NC_UNIFORMS.uSurge.value - dt * 1.4);
    const Q = this.q();
    NC_UNIFORMS.uDrawDist.value = Q.draw;
    this.ways.frame(o.x, o.z);
    this.skyline.update(dt, f.x, f.z, m, this.cells, Q.draw, jump);
    if (m) {
      // colliders: decks ≤ 600 m (all at once after a jump: a car may land on a deck), towers ≤ 1.5 km (time-sliced)
      this.ways.colliders(f.x, f.z, NC.deckColR, jump ? 1e9 : 24);
      this.colT -= dt;
      const d02 = this.colT <= 0 || jump;
      if (d02) this.colT = 0.25;
      this.towerColliders(f.x, f.z, Q.col, jump ? 3 : 0.9, d02 ? (jump ? 2 : 1) : 0);
      // rebuild instances when the view changed enough
      this.rebuildT -= dt;
      const moved = cam.position.distanceToSquared(this.lastCam) > NC.rebuildMove * NC.rebuildMove;
      const turned = 1 - Math.abs(cam.quaternion.dot(this.lastQuat)) > 1 - Math.cos((NC.rebuildTurnDeg * Math.PI) / 360);
      // billboards: D01 within the collider radius, glitch → burst timers, fly-throughs
      this.billboards.physics(f.x, f.z, Q.col, jump ? 400 : 12);
      if (this.billboards.update() || this.billboards.dirty) {
        this.billboards.dirty = false;
        this.dirty = true;
      }
      const fl = ctx.control?.active?.focus ?? cam.position;
      const pf = this.prevFocus;
      if (!jump && Number.isFinite(pf.x)) {
        const lx = pf.x - o.x;
        const lz = pf.z - o.z;
        const b = this.billboards.flyThrough(lx, pf.y, lz, fl.x, fl.y, fl.z, o.x, o.z);
        if (b) {
          const inv = 1 / Math.max(1e-3, Math.sqrt((fl.x - lx) ** 2 + (fl.y - pf.y) ** 2 + (fl.z - lz) ** 2));
          this.billboards.kill(b, (fl.x - lx) * inv, (fl.y - pf.y) * inv, (fl.z - lz) * inv);
          this.glitch.fire(0.7, false);
        }
        const hit = this.holograms.update(dt, this.holoPower(o.x, o.z), o.x, o.z, fl.x, fl.y, fl.z, lx, pf.y, lz);
        if (hit) this.onHoloHit(hit.kind, hit.x, hit.y, hit.z);
      } else this.holograms.update(dt, this.holoPower(o.x, o.z), o.x, o.z, NaN, NaN, NaN, NaN, NaN, NaN);
      // the drone show: its timeline, planes through the swarm, a new show every 3 min while you are in the city
      this.drones.update(o.x, o.z);
      if (!jump && Number.isFinite(pf.x)) this.drones.flyThrough(pf.x - o.x, pf.y, pf.z - o.z, fl.x, fl.y, fl.z, o.x, o.z);
      const inCity = (f.x - m.ax) ** 2 + (f.z - m.az) ** 2 < m.R * m.R;
      if (inCity && !this.drones.active && NC.droneShowS > 0) {
        this.showT -= dt;
        if (this.showT <= 0) {
          this.showT = NC.droneShowS;
          this.drones.vehicle = this.vehicleKind();
          this.drones.start(m, f.x, f.z);
        }
      }
      this.power.update(o.x, o.z);
      // real cars in the light trails around you on an expressway
      this.cars.update(dt, f.x, fl.y, f.z);
      // D03: expressway chains around you, falling towers / spans
      this.ways.sectionsUpdate(f.x, f.z, dt);
      this.columns.update();
      if (this.columns.changed || this.ways.moved) {
        this.columns.changed = false;
        this.ways.moved = false;
        this.dirty = true;
      }
      pf.set(fl.x + o.x, fl.y, fl.z + o.z);
      this.pixels.update();
      if (this.dirty || jump || ((moved || turned) && this.rebuildT <= 0)) this.rebuild(Q);
    } else this.holograms.update(dt, 1, o.x, o.z, NaN, NaN, NaN, NaN, NaN, NaN);
    this.onUpdate?.(dt);
  }

  /** Holograms dim with the power under them (the dancer's projector is on the grid). */
  private holoPower(offX: number, offZ: number): number {
    const c = this.holograms.creatures[2];
    if (!c || !this.metro) return 1;
    return 0.15 + 0.85 * this.power.powerAt(c.mesh.position.x + offX, c.mesh.position.z + offZ);
  }

  /** What the player is (for the drone show's last shape). */
  vehicleKind(): 'car' | 'plane' | 'foot' {
    const mode = this.ctx.game.mode as string;
    if (mode === 'car') return 'car';
    if (mode === 'plane' || mode === 'heli') return 'plane';
    return 'foot';
  }

  /** Fixed step (before physics): the real cars hold their lanes. */
  fixedUpdate(): void {
    this.cars.fixedUpdate();
  }

  /** Every frame in every state: the screen glitch runs in real time. */
  uiUpdate(realDt: number): void {
    this.glitch.update(realDt);
    this.cellClient.update(realDt);
  }

  /** City power at an ABSOLUTE point 0..1 (blackouts dim the holograms). */
  powerAt(ax: number, az: number): number {
    return this.power.powerAt(ax, az);
  }

  private onPlant(dead: boolean): void {
    const m = this.metro;
    if (!m) return;
    const o = this.ctx.origin.offset;
    if (dead) {
      // the reactor goes: two neon blasts up the core, a white-out, slow-mo, the city dark in a wave
      const x = m.plantX - o.x;
      const z = m.plantZ - o.z;
      try {
        this.ctx.fx.blast?.({ position: new THREE.Vector3(x, m.y + 160, z), tier: 'huge', radius: 140, style: 'neon', source: 'neoncity.reactor' });
        setTimeout(() => {
          try {
            this.ctx.fx.blast?.({ position: new THREE.Vector3(x, m.y + 330, z), tier: 'huge', radius: 120, style: 'neon', damage: false, source: 'neoncity.reactor' });
          } catch {
            /* fx absent */
          }
        }, 450);
      } catch {
        /* fx absent */
      }
      this.glitch.fire(1.4, true);
      NC_UNIFORMS.uSurge.value = 1.2;
      this.ctx.events.emit('blackout', { position: new THREE.Vector3(x, m.y, z), radius: m.R + 1500, total: true });
      this.ctx.events.emit('toast', { text: '⚡ The reactor is down: the whole city goes dark (God → World → Restore brings it back)', ms: 5000 });
      this.ctx.events.emit('bigMoment', { position: new THREE.Vector3(x, m.y + 200, z), score: 2.2, kind: 'neoncity.reactor', radius: 400 });
    } else this.ctx.events.emit('toast', { text: '💡 Power restored: the city lights up again' });
  }

  private onSub(ax: number, az: number): void {
    const m = this.metro;
    if (!m) return;
    const o = this.ctx.origin.offset;
    const p = new THREE.Vector3(ax - o.x, m.y + 14, az - o.z);
    try {
      this.ctx.fx.blast?.({ position: p.clone(), tier: 'medium', radius: 40, style: 'neon', damage: false, source: 'neoncity.substation' });
    } catch {
      /* fx absent */
    }
    this.ctx.events.emit('blackout', { position: p, radius: 2500, total: false });
  }

  /** A rolling blackout from an ABSOLUTE point (commands, chaos). */
  blackoutAt(ax: number, az: number, radius = 2500): void {
    const m = this.metro;
    this.power.blackout(ax, az, radius);
    const o = this.ctx.origin.offset;
    this.ctx.events.emit('blackout', { position: new THREE.Vector3(ax - o.x, m?.y ?? 0, az - o.z), radius, total: false });
  }

  private onHoloHit(kind: HoloKind, x: number, y: number, z: number): void {
    this.glitch.fire(1, false);
    this.ctx.events.emit('hologramHit', { kind, position: new THREE.Vector3(x, y, z) });
    this.ctx.events.emit('neon.sfx', { kind: 'chime', gain: 0.9 });
    this.ctx.cameraRig?.blastShake?.(0.25, 0.4, 2);
  }

  private onBlast(p: THREE.Vector3, radius: number): void {
    const m = this.metro;
    if (!m) return;
    const o = this.ctx.origin.offset;
    const ax = p.x + o.x;
    const az = p.z + o.z;
    if ((ax - m.ax) ** 2 + (az - m.az) ** 2 > (m.R + 1500) ** 2) return;
    if (radius >= 15) NC_UNIFORMS.uSurge.value = Math.max(NC_UNIFORMS.uSurge.value, Math.min(1.2, radius / 70));
    this.holograms.disturb(p.x, p.y, p.z, radius * 2);
    this.drones.knock(p.x, p.y, p.z, radius * 1.6 + 20, 400, o.x, o.z);
    this.cars.blast(p.x, p.y, p.z, radius);
    // a big enough blast cuts the power: the blackout rolls out from it
    if (radius >= NC.blackoutBlastR) this.blackoutAt(ax, az, 2500);
  }

  private pickMetro(fx: number, fz: number): void {
    const Q = this.q();
    let best: Metro | null = null;
    try {
      const l = metrosNear(fx, fz, 10000 + Q.draw + 4000);
      for (const m of l) {
        const d = Math.sqrt((m.ax - fx) ** 2 + (m.az - fz) ** 2);
        if (d < m.R + Q.draw + 2000) {
          best = m;
          break;
        }
      }
    } catch (err) {
      if (!this.warned) {
        this.warned = true;
        reportError('[neoncity] metropolis lookup failed', err);
      }
    }
    if (latticeMismatch && !this.warned) {
      this.warned = true;
      reportError('[neoncity] W02 site formula changed: src/terrain/neoncity/lattice.ts no longer matches field.ts site() (city floors are not flat)');
    }
    if (best === this.metro) return;
    this.setMetro(best);
  }

  private setMetro(m: Metro | null): void {
    this.clearCells();
    this.metro = m;
    this.ways.setMetro(m, NC.streaks);
    this.billboards.setMetro(m);
    this.holograms.setMetro(m);
    this.drones.stop();
    this.cars.setMetro(m);
    this.showT = 40;
    try {
      this.power.setMetro(m);
      const pm = this.power.material();
      const pg = this.power.geometry();
      if (pm && pg) warmMaterials(this.ctx, [{ material: pm, geometry: pg }]);
    } catch (err) {
      reportError('[neoncity] power plant failed', err);
    }
    if (m) this.pixels.floor.value = m.y + 0.6;
    this.ways.setStreakCount(this.q().streaks);
    this.dirty = true;
    if (!m) return;
    // every cell of the city, nearest to the focus first (sliced job)
    const f = this.focusAbs(_f);
    const keys: { k: number; cx: number; cz: number; d: number }[] = [];
    const i0 = Math.floor((m.ax - m.R - 300) / CELL);
    const i1 = Math.floor((m.ax + m.R + 300) / CELL);
    const j0 = Math.floor((m.az - m.R - 300) / CELL);
    const j1 = Math.floor((m.az + m.R + 300) / CELL);
    for (let i = i0; i <= i1; i++) {
      for (let j = j0; j <= j1; j++) {
        const cx = (i + 0.5) * CELL;
        const cz = (j + 0.5) * CELL;
        if ((cx - m.ax) ** 2 + (cz - m.az) ** 2 > (m.R + 900) ** 2) continue;
        keys.push({ k: cellKey(i, j), cx: i, cz: j, d: (cx - f.x) ** 2 + (cz - f.z) ** 2 });
      }
    }
    keys.sort((a, b) => a.d - b.d);
    this.queue = [];
    for (const k of keys) this.queue.push(k.cx, k.cz);
    this.pending = keys.length;
    this.startJob(m);
  }

  private startJob(m: Metro): void {
    if (this.jobOn) return;
    this.jobOn = true;
    let qi = 0;
    // B27-b: cells come from the worker in batches of 6 (≤ 2 in flight); a failed batch is generated here instead
    const back: number[] = [];
    let flying = 0;
    const W = this.cellClient;
    // ASK-T5-mxr4ft9z: main-thread cells use cached highway routes only; a provisional cell warms its missing routes
    // here in slices (one routeGen step per call) and is generated again (exact sync after 3 tries)
    let warm: Generator<void, void, void> | null = null;
    const tries = new Map<number, number>();
    const send = (batch: number[]): boolean => {
      const ok = W.requestCells(m, batch, (cells) => {
        flying--;
        if (this.metro !== m) return;
        if (!cells) {
          back.push(...batch);
          return;
        }
        for (const c of cells) if (c && !this.cells.has(c.key)) this.addCell(c);
      });
      if (ok) flying++;
      return ok;
    };
    this.ctx.tasks.enqueue('neoncity', () => {
      if (this.metro !== m) {
        this.jobOn = false;
        return true;
      }
      if (warm) {
        try {
          if (warm.next().done) warm = null;
        } catch {
          warm = null;
        }
        return false;
      }
      if (this.urgent.length) {
        if (!W.ok) back.unshift(...this.urgent.splice(0));
        else if (W.cellsInFlight < 2) {
          const batch = this.urgent.splice(0, 12);
          if (!send(batch)) this.urgent.unshift(...batch);
        }
      }
      if (W.ok && qi < this.queue.length) {
        while (qi < this.queue.length && W.cellsInFlight < 2) {
          const batch = this.queue.slice(qi, qi + 12);
          if (!send(batch)) break;
          qi += batch.length;
        }
      }
      let cx: number;
      let cz: number;
      if (back.length) {
        cx = back.shift()!;
        cz = back.shift()!;
      } else if (!W.ok && qi < this.queue.length) {
        cx = this.queue[qi++];
        cz = this.queue[qi++];
      } else {
        this.pending = Math.max(0, (this.queue.length - qi) / 2) + flying * 6;
        if (qi >= this.queue.length && flying <= 0 && !this.urgent.length) {
          this.jobOn = false;
          this.pending = 0;
          this.queue = []; // consumed: a restart (ensureCells' urgent cells) must not resend the whole city
          return true;
        }
        return false;
      }
      this.pending = Math.max(0, (this.queue.length - qi + back.length) / 2) + flying * 6;
      try {
        const key = cellKey(cx, cz);
        if (!this.cells.has(key)) {
          const t = tries.get(key) ?? 0;
          const cell = t < 3 ? genCell(m, cx, cz, undefined, JOB_Q) : genCell(m, cx, cz);
          if (t < 3 && JOB_Q.misses! > 0) {
            tries.set(key, t + 1);
            back.unshift(cx, cz);
            const x0 = cx * CELL - 60;
            const z0 = cz * CELL - 60;
            warm = JOB_Q.missKeys!.length >= JOB_Q.misses! ? routeMissesJob(JOB_Q.missKeys!.slice()) : warmRegionJob(x0, z0, x0 + CELL + 120, z0 + CELL + 120);
          } else if (cell) this.addCell(cell);
        }
      } catch (err) {
        reportError('[neoncity] cell generation failed', err);
      }
      return false;
    }, 1);
  }

  private addCell(cell: TowerCell): void {
    const n = cell.n;
    const rec: CellRec = {
      cell,
      key: cell.key,
      serial: this.serial++,
      flags: new Uint8Array(n),
      lr: new Float32Array(n),
      lg: new Float32Array(n),
      lb: new Float32Array(n),
      cols: new Array(n).fill(null),
      d02: null,
      setName: '',
      live: false,
    };
    rec.setName = `nc-${rec.serial}`;
    for (let q = 0; q < n; q++) {
      rec.lr[q] = lin(cell.r[q]);
      rec.lg[q] = lin(cell.g[q]);
      rec.lb[q] = lin(cell.b[q]);
    }
    this.cells.set(cell.key, rec);
    this.bySet.set(rec.setName, rec);
    this.billboards.addCell(rec);
    this.dirty = true;
  }

  private clearCells(): void {
    for (const c of this.cells.values()) this.dropCellPhysics(c);
    this.cells.clear();
    this.bySet.clear();
    this.queue = [];
    this.urgent.length = 0;
    this.pending = 0;
    this.ctx.tasks.cancel('neoncity');
    this.jobOn = false;
  }

  private rebuild(Q: { draw: number; near: number }): void {
    const cam = this.ctx.engine.camera;
    const o = this.ctx.origin.offset;
    this.dirty = false;
    this.rebuildT = NC.rebuildMinS;
    this.lastCam.copy(cam.position);
    this.lastQuat.copy(cam.quaternion);
    this.drawn = this.towers.rebuild(this.cells.values(), cam, o.x, o.z, Q.near, Q.draw);
    this.skyline.markDirty(); // cells / destroyed towers changed what the impostor must fill
    // decks share the towers' frustum and root base
    const fr = this.towers.frustum;
    this.ways.rebuild(fr, cam.position.x + o.x, cam.position.z + o.z, o.x, o.z, this.towers.rootAbsX, this.towers.rootAbsZ, Math.min(Q.draw, NC.deckDraw));
    this.billboards.rebuild(fr, cam.position.x + o.x, cam.position.z + o.z, o.x, o.z, this.towers.rootAbsX, this.towers.rootAbsZ, Math.min(Q.draw, NC.billboardDraw));
  }

  // ─────────────────────────────── tower colliders + D02 ───────────────────────────────

  /**
   * Tower colliders within `radius` of the focus (nearest cells first is not needed: the slice is small), at most
   * `ms` of work per call; `d02` = how many cells may register with D02 now (each registers ~100 lots with D01).
   */
  private towerColliders(fx: number, fz: number, radius: number, ms: number, d02: number): void {
    const r2 = radius * radius;
    const out2 = (radius + 300) ** 2;
    const t0 = performance.now();
    let over = false;
    for (const c of this.cells.values()) {
      const cell = c.cell;
      const x0 = cell.cx * CELL;
      const z0 = cell.cz * CELL;
      const qx = Math.max(x0, Math.min(fx, x0 + CELL));
      const qz = Math.max(z0, Math.min(fz, z0 + CELL));
      const cd2 = (qx - fx) ** 2 + (qz - fz) ** 2;
      if (cd2 > out2) {
        if (c.d02 || c.live) this.dropCellPhysics(c);
        continue;
      }
      // D02: the whole cell registers once any of it is in range (≤ d02 cells per call)
      if (!c.d02 && cd2 < r2 && d02 > 0) {
        this.registerD02(c);
        d02--;
      }
      if (over) continue;
      for (let q = 0; q < cell.n; q++) {
        const d2 = (cell.x[q] - fx) ** 2 + (cell.z[q] - fz) ** 2;
        if (!c.cols[q] && d2 < r2 && !(c.flags[q] & F_DOWN)) {
          c.cols[q] = this.buildCollider(c, q);
          c.live = true;
          this.columns.bindColliders(c, q, c.cols[q]!);
          if (c.flags[q] & F_HIDDEN) this.enableCols(c, q, false);
          if ((q & 3) === 3 && performance.now() - t0 > ms) {
            over = true;
            break;
          }
        } else if (c.cols[q] && d2 > out2) this.removeCols(c, q);
      }
    }
  }

  private buildCollider(c: CellRec, q: number): number[] {
    const cell = c.cell;
    const phys = this.ctx.physics;
    const o = this.ctx.origin.offset;
    const x = cell.x[q] - o.x;
    const z = cell.z[q] - o.z;
    const y = cell.y;
    const w = cell.w[q];
    const h = cell.h[q];
    const d = cell.d[q];
    const yaw = cell.yaw[q];
    const kind = cell.kind[q];
    const id = c.serial * 4096 + q;
    const out: number[] = [];
    const grp = groups(G.WORLD);
    const add = (desc: RAPIER_T.ColliderDesc | null) => {
      if (!desc) return;
      desc.setCollisionGroups(grp).setFriction(0.45);
      const col = phys.world.createCollider(desc);
      phys.tag(col, { kind: 'building', material: 'glass', id, data: { neoncity: c.setName } });
      out.push(col.handle);
    };
    const box = (bw: number, bd: number, y0: number, y1: number, rot: number) => {
      _q.setFromEuler(_e.set(0, rot, 0));
      add(RAPIER.ColliderDesc.cuboid((bw * w) / 2, ((y1 - y0) * h) / 2, (bd * d) / 2).setTranslation(x, y + ((y0 + y1) / 2) * h, z).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }));
    };
    const hull = (n: number, r0: number, r1: number, y1: number, a0: number) => {
      let k = 0;
      const c0 = Math.cos(yaw);
      const s0 = Math.sin(yaw);
      for (let ring = 0; ring < 2; ring++) {
        const r = ring ? r1 : r0;
        const yy = y + (ring ? y1 * h : 0);
        for (let i = 0; i < n; i++) {
          const a = a0 + (i / n) * Math.PI * 2;
          const lx = Math.sin(a) * r * w;
          const lz = Math.cos(a) * r * d;
          _hull[k++] = x + c0 * lx + s0 * lz;
          _hull[k++] = yy;
          _hull[k++] = z - s0 * lx + c0 * lz;
        }
      }
      add(RAPIER.ColliderDesc.convexHull(_hull.subarray(0, k)));
    };
    try {
      if (kind === K_SLAB) {
        box(1, 1, 0, 0.64, yaw);
        box(0.8, 0.84, 0.64, 0.87, yaw);
        box(0.58, 0.64, 0.87, 1, yaw);
      } else if (kind === K_ZIG) {
        for (let k = 0; k < 5; k++) box(1 - 0.17 * k, 1 - 0.17 * k, k / 5, (k + 1) / 5, yaw);
      } else if (kind === K_NEEDLE) {
        hull(12, 0.5, 0.11, 0.86, Math.PI / 12);
      } else if (kind === K_RING) {
        hull(8, 0.34, 0.13, 0.9, Math.PI / 8);
      } else if (kind === K_TWIST) {
        const tw = cell.param[q];
        for (let k = 0; k < 4; k++) {
          const ym = (k + 0.5) / 4;
          const s = 1 - 0.16 * ym;
          box(s * 0.92, s * 0.92, k / 4, (k + 1) / 4, yaw + tw * ym);
        }
      }
    } catch (err) {
      reportError('[neoncity] tower collider failed', err);
    }
    return out;
  }

  private enableCols(c: CellRec, q: number, on: boolean): void {
    const hs = c.cols[q];
    if (!hs) return;
    const w = this.ctx.physics.world;
    for (const h of hs) w.getCollider(h)?.setEnabled(on);
  }

  removeCols(c: CellRec, q: number): void {
    const hs = c.cols[q];
    if (!hs) return;
    const w = this.ctx.physics.world;
    for (const h of hs) {
      const col = w.getCollider(h);
      if (col) w.removeCollider(col, false);
    }
    c.cols[q] = null;
  }

  private dropCellPhysics(c: CellRec): void {
    this.columns.dropCell(c);
    if (c.d02) {
      const un = c.d02;
      c.d02 = null;
      try {
        un();
      } catch (err) {
        reportError('[neoncity] D02 unregister failed', err);
      }
    }
    for (let q = 0; q < c.cell.n; q++) this.removeCols(c, q);
    c.live = false;
  }

  /** D02 set of one cell: slabs + ziggurats (box sections), neon facade chunks; its column towers → D01 / D03. */
  private registerD02(c: CellRec): void {
    this.columns.registerCell(c);
    const cd = this.ctx.cityDamage;
    if (!cd || c.d02) return;
    const cell = c.cell;
    const o = this.ctx.origin.offset;
    const lots: LotSpec[] = [];
    for (let q = 0; q < cell.n; q++) {
      const kind = cell.kind[q];
      if ((kind !== K_SLAB && kind !== K_ZIG) || c.flags[q] & F_DOWN) continue;
      const x = cell.x[q] - o.x;
      const z = cell.z[q] - o.z;
      const w = cell.w[q];
      const h = cell.h[q];
      const d = cell.d[q];
      const yaw = cell.yaw[q];
      const accent = NEON_DISTRICT_COLORS[cell.district[q]];
      const secs: SectionLike[] = [];
      const sec = (sw: number, sd: number, y0: number, y1: number) => {
        secs.push({
          cx: x, cz: z, y: cell.y + y0 * h, w: sw * w, h: (y1 - y0) * h, d: sd * d, yaw, style: 1, color: 0x10121c, accent,
          seed: cell.seed[q] * 1000, floorH: 4, baseOff: y0 * h, groundH: 0, lit: 1, tower: true,
        });
      };
      if (kind === K_SLAB) {
        sec(1, 1, 0, 0.64);
        sec(0.8, 0.84, 0.64, 0.87);
        sec(0.58, 0.64, 0.87, 1);
      } else {
        for (let k = 0; k < 5; k++) sec(1 - 0.17 * k, 1 - 0.17 * k, k / 5, (k + 1) / 5);
      }
      lots.push({ id: c.serial * 4096 + q, x, z, w, d, h, yaw, y: cell.y, sections: secs, material: 'glass' });
    }
    if (!lots.length) {
      c.d02 = () => {};
      return;
    }
    try {
      c.d02 = cd.registerSet({
        name: c.setName,
        lots,
        hide: (id, hidden) => this.hideLot(c, id % 4096, hidden),
        collider: (id) => {
          const hs = c.cols[id % 4096];
          return hs && hs.length ? this.ctx.physics.world.getCollider(hs[0]) : null;
        },
        material: this.facade ?? undefined,
      });
    } catch (err) {
      reportError('[neoncity] D02 registration failed', err);
      c.d02 = () => {};
    }
  }

  private hideLot(c: CellRec, q: number, hidden: boolean): void {
    if (q < 0 || q >= c.cell.n) return;
    const was = (c.flags[q] & F_HIDDEN) !== 0;
    if (was === hidden) return;
    if (hidden) c.flags[q] |= F_HIDDEN;
    else {
      c.flags[q] &= ~F_HIDDEN;
      // a D02 restore (world or local) brings a downed tower back
      if (c.flags[q] & F_DOWN) {
        c.flags[q] &= ~F_DOWN;
        this.towersDown = Math.max(0, this.towersDown - 1);
      }
    }
    this.enableCols(c, q, !hidden);
    this.dirty = true;
  }

  /** World restore: every tower stands again. */
  restoreAll(): void {
    let any = false;
    for (const c of this.cells.values()) {
      for (let q = 0; q < c.cell.n; q++) {
        if (c.flags[q] & F_DOWN) {
          c.flags[q] &= ~F_DOWN;
          any = true;
        }
      }
    }
    this.towersDown = 0;
    if (any) {
      // re-register: D02 dropped the downed lots from its sets on our side (we skipped them)
      for (const c of this.cells.values()) this.dropCellPhysics(c);
      this.colT = 0;
    }
    this.columns.restoreAll();
    this.ways.restoreAll();
    this.billboards.reviveAll();
    this.power.reviveAll();
    this.dirty = true;
  }

  // ─────────────────────────────── queries ───────────────────────────────

  /** Generated towers (status). */
  towerCount(): number {
    let n = 0;
    for (const c of this.cells.values()) n += c.cell.n;
    return n;
  }

  /** The tallest standing tower within r of an ABSOLUTE point (generated cells only). */
  tallest(ax: number, az: number, r: number): { cell: CellRec; q: number } | null {
    let best: { cell: CellRec; q: number } | null = null;
    let bh = 0;
    for (const c of this.cells.values()) {
      const cell = c.cell;
      for (let q = 0; q < cell.n; q++) {
        if (c.flags[q] & (F_DOWN | F_HIDDEN)) continue;
        if ((cell.x[q] - ax) ** 2 + (cell.z[q] - az) ** 2 > r * r) continue;
        if (cell.h[q] > bh) {
          bh = cell.h[q];
          best = { cell: c, q };
        }
      }
    }
    return best;
  }

  /** Make sure the cells around an ABSOLUTE point exist now (teleport targets). */
  ensureCells(ax: number, az: number, r: number): void {
    const m = this.metro;
    if (!m) return;
    for (let i = Math.floor((ax - r) / CELL); i <= Math.floor((ax + r) / CELL); i++) {
      for (let j = Math.floor((az - r) / CELL); j <= Math.floor((az + r) / CELL); j++) {
        const k = cellKey(i, j);
        if (this.cells.has(k)) continue;
        // ASK-T5-mxr4ft9z: cached highway routes only; a provisional cell goes to the job's urgent list (worker / warm)
        const cell = genCell(m, i, j, undefined, ENSURE_Q);
        if (ENSURE_Q.misses! > 0) {
          this.urgent.push(i, j);
          continue;
        }
        if (cell) this.addCell(cell);
      }
    }
    if (this.urgent.length && !this.jobOn) this.startJob(m);
  }

  forceMetro(m: Metro | null): void {
    if (m !== this.metro) this.setMetro(m);
  }

  dispose(): void {
    for (const off of this.offs) off();
    this.offs.length = 0;
    this.clearCells();
    this.towers.dispose();
    this.ways.dispose();
    this.billboards.dispose();
    this.pixels.dispose();
    this.holograms.dispose();
    this.glitch.dispose();
    this.power.dispose();
    this.drones.dispose();
    this.columns.dispose();
    this.cars.dispose();
    this.skyline.dispose();
    this.cellClient.dispose();
    this.facade?.dispose();
    this.facade = null;
  }
}

const _f = new THREE.Vector3();

/** ASK-T5-mxr4ft9z: cachedOnly corridor queries of the main-thread cell paths (outputs read right after each call). */
const JOB_Q: CorridorQuery = { cachedOnly: true, misses: 0, missKeys: [] };
const ENSURE_Q: CorridorQuery = { cachedOnly: true, misses: 0 };
