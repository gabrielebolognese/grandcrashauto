import * as THREE from 'three';
import { reportError } from '../../core/debugOverlay';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import type { DamageInput, DestructibleHandle, DestructibleKind } from '../damage/types';
import { WILDFIRE } from './config';
import { CELL, F_DOUSED, FireGrid, HALF, keyOf, S_BURNING, S_BURNT, S_FREE, S_FRESH, type StepEnv } from './FireGrid';
import { FireWhirl, type WhirlHost } from './FireWhirl';
import { FlameMesh } from './FlameMesh';
import { K_BUILDING, K_FOREST } from './fuel';
import { ScarLayer } from './ScarLayer';
import { SmokeColumns } from './SmokeColumns';
import { FireSound } from './sound';
import type { IFireSpread } from './types';

/**
 * D05 · Wildfire: `ctx.fire` (IFireSpread). Fire is alive: cells catch from explosions, fire / lava hits, beams,
 * plane crashes, lightning and every `ctx.fire.ignite` caller (fuel trails, fire rivers, burning wrecks, scatter
 * hits, craters, silo embers); they spread downwind / uphill through forest, wheat and grass, stop at roads, rivers
 * and in the rain, burn what stands in them through D01 'fire' (cars cook off, buildings collapse), leave black
 * scars and charred trees, raise leaning smoke columns, and a big fire in strong wind spins up a fire whirl.
 * Put out with floods / the fire truck's cannon (`extinguish`), rain, `burn out` or God ▸ World ▸ Restore destruction.
 */

const QCAP = 2048;
const BUILDING_KINDS: readonly DestructibleKind[] = ['building'];
const DX = [1, -1, 0, 0, 1, 1, -1, -1];
const DZ = [0, 0, 1, -1, 1, -1, 1, -1];
const _p = new THREE.Vector3();
const _e = new THREE.Vector3();
const _up = new THREE.Vector3(0, 1, 0);
const _hs: DestructibleHandle[] = [];
const EMBERS = { kind: 'embers', density: 0.9, color: 0xff7a2a };
/** REUSED D01 inputs (applied at depth 0 from update, never nested) and event payloads (listeners copy). */
const _tickIn: DamageInput = { position: new THREE.Vector3(), radius: 11.5, impulse: 0, damage: 0, kind: 'fire', source: 'wildfire', push: false, noDedupe: true, falloff: 'none' };
const _bldIn: DamageInput = { position: new THREE.Vector3(), radius: 10, impulse: 0, damage: 0, kind: 'fire', source: 'wildfire', push: false, noDedupe: true, falloff: 'none' };
const _ignEv = { position: new THREE.Vector3(), radius: 0, cells: 0, source: '' };
const _cluEv = { position: new THREE.Vector3(), intensity: 0, cells: 0, distance: 0 };
const _npcEv = { position: new THREE.Vector3(), count: 0, scream: true };

export class WildfireSystem implements FeatureSystem, IFireSpread, WhirlHost {
  readonly name = 'wildfire';
  grid: FireGrid;
  flames: FlameMesh | null = null;
  smoke: SmokeColumns | null = null;
  scars: ScarLayer | null = null;
  whirl: FireWhirl;
  private offs: (() => void)[] = [];
  private env: StepEnv = { now: 0, rain: 0, wet: 0, capScale: 1, windF: new Float32Array(8), fax: 0, faz: 0, freeze2: 9e6 };
  /** Ignition queue: ABSOLUTE cell centres + intensity + min fuel. */
  private q = new Float64Array(QCAP * 4);
  private qHead = 0;
  private qLen = 0;
  private flameT = 0;
  private flamesDirty = false;
  private clusterT = 0;
  private audioT = 0;
  private dmgAcc = 0;
  private dmgCursor = 0;
  private dropCursor = 0;
  private bldT = new Map<number, number>();
  private screamX = new Float64Array(8);
  private screamZ = new Float64Array(8);
  private screamT = new Float32Array(8).fill(-1e9);
  private screamK = 0;
  private smokeAcc = 0;
  private emberAcc = 0;
  private lightT = 0;
  private steamT = 0;
  private embersOn = false;
  private nearHeat = 0;
  private fellQ = new Int32Array(16);
  private fellN = 0;
  private fellT = 0;
  private sound: FireSound;
  private roarTarget = 0;
  private roarLvl = 0;
  private whirlLvl = 0;
  /** Wind this frame (m/s, override or the weather's). */
  windX = 0;
  windZ = 0;
  private readonly st = { burning: 0, burnt: 0, clusters: 0, whirls: 0 };
  private readonly order = new Int32Array(3);
  private readonly orderD = new Float32Array(3);
  private idSpread: number;
  private idDraw: number;

  constructor(readonly ctx: GameContext) {
    this.grid = new FireGrid(ctx);
    this.whirl = new FireWhirl(ctx, this);
    this.sound = new FireSound(ctx);
    this.idSpread = ctx.perf.id('wildfire.spread');
    this.idDraw = ctx.perf.id('wildfire.draw');
  }

  init(): void {
    const ctx = this.ctx;
    this.flames = new FlameMesh(ctx);
    this.smoke = new SmokeColumns(ctx);
    this.scars = new ScarLayer(ctx, this.grid);
    const scars = this.scars;
    this.grid.onBurnt = (i) => {
      const k = this.grid.kind[i];
      if (k !== K_BUILDING && !this.buried.has(keyOf(this.grid.ix[i], this.grid.iz[i]))) scars.add(i);
      // now and then a charred tree comes down in the burnt stand
      if (k === K_FOREST && Math.random() < 0.15 && this.fellN < this.fellQ.length) this.fellQ[this.fellN++] = i;
    };
    this.grid.onFree = (i) => scars.remove(i);
    this.grid.onIgnite = () => {
      this.flamesDirty = true;
    };
    warmMaterials(ctx, [
      { material: this.flames.mat, geometry: this.flames.geo },
      { material: this.smoke.mat, geometry: this.smoke.geo },
      { material: this.scars.mat, geometry: this.scars.geo },
    ]);
    const ev = ctx.events;
    this.offs.push(
      ev.on('damage.hit', (e) => this.onDamageHit(e.input, e.surface)),
      ev.on('planeImpact', (e) => {
        if (e.replay || e.outcome === 'landing' || e.surface === 'water' || e.outcome === 'waterCrash' || e.outcome === 'ditching') return;
        const ns = Math.abs(e.normalSpeed || 0);
        const r = Math.max(10, Math.min(40, 10 + 0.12 * ns + 4 * Math.log10(Math.max(1, (e.energy || 0) / 1e6))));
        const o = ctx.origin.offset;
        this.igniteAbs(e.position.x + o.x, e.position.z + o.z, r, 1, 'plane.crash');
      }),
      ev.on('lightning', (e) => {
        const rain = ctx.env.weather?.rain ?? 0;
        if (rain > 0.3 || !e.position) return;
        const o = ctx.origin.offset;
        this.igniteAbs(e.position.x + o.x, e.position.z + o.z, 6, 1, 'lightning', 0.5);
      }),
      ev.on('originShift', () => {
        this.flamesDirty = true;
      }),
      ev.on('damage.restored', (e) => {
        if (e.near) this.clearNear(e.near, e.radius ?? 50);
        else this.clearAll();
      }),
    );
  }

  // ─────────────────────────────── IFireSpread ───────────────────────────────

  get stats(): { burning: number; burnt: number; clusters: number; whirls: number } {
    const s = this.st;
    s.burning = this.grid.nBurning;
    s.burnt = this.grid.nBurnt;
    s.clusters = this.grid.nClu;
    s.whirls = this.whirl.spawned;
    return s;
  }

  ignite(pos: THREE.Vector3, radius: number, intensity = 1): void {
    if (!pos) return;
    const o = this.ctx.origin.offset;
    this.igniteAbs(pos.x + o.x, pos.z + o.z, radius, intensity, 'api');
  }

  extinguish(pos: THREE.Vector3, radius: number): void {
    if (!pos) return;
    const o = this.ctx.origin.offset;
    this.extinguishAbs(pos.x + o.x, pos.z + o.z, radius);
  }

  at(x: number, z: number): number {
    const o = this.ctx.origin.offset;
    const i = this.grid.find(Math.floor((x + o.x) / CELL), Math.floor((z + o.z) / CELL));
    return i >= 0 && this.grid.state[i] === S_BURNING ? this.grid.inten[i] : 0;
  }

  /** FR-0021: cells under lava (grid keys). A scar quad spans 20 m between its corners: it hung over the lava in every dip. */
  private readonly buried = new Set<number>();

  bury(ax: number, az: number): void {
    const ix = Math.floor(ax / CELL), iz = Math.floor(az / CELL);
    const key = keyOf(ix, iz);
    if (this.buried.has(key)) return;
    if (this.buried.size >= 40000) this.buried.clear();
    this.buried.add(key);
    const i = this.grid.find(ix, iz);
    if (i >= 0) this.scars?.remove(i);
  }

  unbury(): void {
    this.buried.clear();
  }

  // ─────────────────────────────── ignition / extinguish ───────────────────────────────

  /** Queue every cell within r of an ABSOLUTE point (at least the one under it). Returns the cells queued. */
  igniteAbs(ax: number, az: number, r: number, intensity: number, source: string, minFuel = 0.02): number {
    if (!Number.isFinite(ax) || !Number.isFinite(az)) return 0;
    const R = Math.max(0, Math.min(150, r || 0));
    const g = this.grid;
    const x0 = Math.floor((ax - R) / CELL), x1 = Math.floor((ax + R) / CELL);
    const z0 = Math.floor((az - R) / CELL), z1 = Math.floor((az + R) / CELL);
    const cx = Math.floor(ax / CELL), cz = Math.floor(az / CELL);
    const r2 = (R + HALF * 0.7) * (R + HALF * 0.7);
    let n = 0;
    for (let iz = z0; iz <= z1; iz++) {
      for (let ix = x0; ix <= x1; ix++) {
        if (this.qLen >= QCAP) break;
        const mx = ix * CELL + HALF - ax, mz = iz * CELL + HALF - az;
        if (!(ix === cx && iz === cz) && mx * mx + mz * mz > r2) continue;
        const i = g.find(ix, iz);
        if (i >= 0 && g.state[i] !== S_FRESH) continue;
        const o = ((this.qHead + this.qLen) % QCAP) * 4;
        this.q[o] = ix;
        this.q[o + 1] = iz;
        this.q[o + 2] = intensity;
        this.q[o + 3] = minFuel;
        this.qLen++;
        n++;
      }
    }
    if (n > 0) {
      const off = this.ctx.origin.offset;
      _e.set(ax - off.x, 0, az - off.z);
      try {
        _e.y = this.ctx.world.groundHeightAt(_e.x, _e.z);
      } catch {
        /* 0 */
      }
      if (R >= 20) this.ctx.craters?.mark(_e, R * 0.85, 'burnscar');
      _ignEv.position.copy(_e);
      _ignEv.radius = R;
      _ignEv.cells = n;
      _ignEv.source = source;
      this.ctx.events.emit('wildfire.ignite', _ignEv);
    }
    return n;
  }

  private processQueue(now: number): void {
    const g = this.grid;
    let guard = 0;
    while (this.qLen > 0 && guard++ < 512) {
      const o = this.qHead * 4;
      const ix = this.q[o], iz = this.q[o + 1];
      let i = g.find(ix, iz);
      if (i < 0) {
        if (g.samplesLeft <= 0) break; // next frame
        i = g.cellAt(ix, iz, true);
      }
      this.qHead = (this.qHead + 1) % QCAP;
      this.qLen--;
      if (i < 0) continue;
      if (g.state[i] === S_FRESH && g.fuel[i] >= this.q[o + 3]) g.igniteCell(i, now, this.q[o + 2]);
    }
  }

  extinguishAbs(ax: number, az: number, r: number): number {
    const g = this.grid;
    const R = Math.max(1, Math.min(400, r || 0));
    const now = this.ctx.engine.time;
    const x0 = Math.floor((ax - R) / CELL), x1 = Math.floor((ax + R) / CELL);
    const z0 = Math.floor((az - R) / CELL), z1 = Math.floor((az + R) / CELL);
    const r2 = (R + HALF) * (R + HALF);
    let n = 0;
    const off = this.ctx.origin.offset;
    for (let iz = z0; iz <= z1; iz++) {
      for (let ix = x0; ix <= x1; ix++) {
        const mx = ix * CELL + HALF - ax, mz = iz * CELL + HALF - az;
        if (mx * mx + mz * mz > r2) continue;
        const i = g.find(ix, iz);
        if (i < 0 || g.state[i] !== S_BURNING) continue;
        g.burnOut(i, now, true);
        n++;
        if (this.steamT <= 0) {
          this.steamT = 0.15;
          this.ctx.fx.steam?.(_p.set(ix * CELL + HALF - off.x, g.y[i] + 1.5, iz * CELL + HALF - off.z), 3);
        }
      }
    }
    // queued ignitions there are cancelled too (the water got there first)
    if (this.qLen > 0 && R >= 8) {
      for (let k = 0; k < this.qLen; k++) {
        const o = ((this.qHead + k) % QCAP) * 4;
        const mx = this.q[o] * CELL + HALF - ax, mz = this.q[o + 1] * CELL + HALF - az;
        if (mx * mx + mz * mz <= r2) this.q[o + 3] = 99; // never enough fuel
      }
    }
    if (n) this.flamesDirty = true;
    return n;
  }

  /** Every burning cell out at once (scars stay): `burn out`. */
  putOutAll(): number {
    const g = this.grid;
    const now = this.ctx.engine.time;
    let n = 0;
    while (g.nBurning > 0) {
      g.burnOut(g.burnList[g.nBurning - 1], now, true);
      n++;
    }
    this.qHead = this.qLen = 0;
    this.whirl.clear();
    this.flamesDirty = true;
    return n;
  }

  // ─────────────────────────────── D01 / events ───────────────────────────────

  private onDamageHit(inp: Readonly<DamageInput>, surface: 'ground' | 'water' | 'air'): void {
    const k = inp.kind;
    if (k !== 'fire' && k !== 'lava' && k !== 'explosion' && k !== 'beam' && k !== 'electric' && k !== 'flood') return;
    const src = inp.source ?? '';
    if (src.startsWith('wildfire')) return;
    const p = inp.position;
    if (!p) return;
    const r = Math.max(0, inp.radius || 0);
    if (k === 'flood') {
      this.extinguish(p, Math.max(3, r));
      return;
    }
    if (surface === 'water' || inp.target) return; // never on water; directed hits light nothing around them
    const o = this.ctx.origin.offset;
    if (k === 'beam' || k === 'electric') {
      const d = inp.dir;
      const len = inp.length ?? 0;
      if (d && len > 1) {
        const dl = Math.sqrt(d.x * d.x + d.y * d.y + d.z * d.z) || 1;
        const steps = Math.min(24, Math.ceil(len / 10));
        for (let s = 0; s <= steps; s++) {
          const t = (s / steps) * len;
          const x = p.x + (d.x / dl) * t, y = p.y + (d.y / dl) * t, z = p.z + (d.z / dl) * t;
          if (y - this.groundAt(x, z) < 4) this.igniteAbs(x + o.x, z + o.z, Math.max(4, r), 1, src || k);
        }
        return;
      }
      if (p.y - this.groundAt(p.x, p.z) < 4) this.igniteAbs(p.x + o.x, p.z + o.z, Math.max(4, r), 1, src || k);
      return;
    }
    const agl = p.y - this.groundAt(p.x, p.z);
    if (k === 'explosion') {
      if (r < WILDFIRE.explosionMinR || agl > Math.max(6, 0.6 * r)) return;
      this.igniteAbs(p.x + o.x, p.z + o.z, 0.5 * r, 0.7, src || k);
      return;
    }
    // fire / lava
    if (agl > 6 + r) return;
    this.igniteAbs(p.x + o.x, p.z + o.z, Math.max(2, r), 1, src || k);
  }

  private groundAt(x: number, z: number): number {
    try {
      const g = this.ctx.world.groundHeightAt(x, z);
      return Number.isFinite(g) ? g : 0;
    } catch {
      return 0;
    }
  }

  // ─────────────────────────────── per frame ───────────────────────────────

  update(dt0: number): void {
    const ctx = this.ctx;
    const g = this.grid;
    if (!this.flames || !this.smoke || !this.scars) return;
    const dt = Math.min(0.1, Math.max(0, dt0));
    const now = ctx.engine.time;
    const F = WILDFIRE;
    const lvl = ctx.quality.level;
    const off = ctx.origin.offset;
    const cam = ctx.engine.camera.position;
    this.steamT -= dt;

    // wind: the fire's own override, else the weather's
    if (F.windOverride > 0) {
      const a = (F.windDirDeg * Math.PI) / 180;
      this.windX = Math.sin(a) * F.windOverride;
      this.windZ = -Math.cos(a) * F.windOverride;
    } else {
      const w = ctx.env.wind;
      this.windX = w ? w.x : 0;
      this.windZ = w ? w.z : 0;
    }
    const busy = g.nBurning > 0 || this.qLen > 0;
    if (busy) {
      ctx.perf.begin(this.idSpread);
      try {
        const env = this.env;
        env.now = now;
        env.rain = ctx.env.weather?.rain ?? 0;
        env.wet = ctx.env.weather?.wetness ?? 0;
        env.fax = cam.x + off.x;
        env.faz = cam.z + off.z;
        env.freeze2 = F.freezeM * F.freezeM;
        const cap = Math.max(10, (F.capBurning as Record<string, number>)[lvl] ?? 250);
        env.capScale = Math.max(0.1, Math.min(1, (cap - g.nBurning) / (0.25 * cap)));
        const ws = Math.sqrt(this.windX * this.windX + this.windZ * this.windZ);
        const wk = F.windK * Math.min(1, ws / Math.max(0.1, F.windFull));
        for (let d = 0; d < 8; d++) {
          const l = d < 4 ? 1 : Math.SQRT1_2;
          const dot = ws > 0.01 ? ((this.windX * DX[d] + this.windZ * DZ[d]) * l) / ws : 0;
          env.windF[d] = Math.max(F.windMin, 1 + wk * dot);
        }
        g.samplesLeft = Math.max(1, F.samplesPerFrame) * (this.qLen > 0 ? 2 : 1);
        this.processQueue(now);
        g.step(dt, env);
        // over the cap: the oldest burn out early
        let guard = 0;
        while (g.nBurning > cap && guard++ < 8) {
          const o = g.oldestBurning();
          if (o < 0) break;
          g.burnOut(o, now, false);
        }
        this.damageTicks(dt, now, env.fax, env.faz);
        this.charTrees(dt);
      } catch (err) {
        reportError('[wildfire] spread', err);
      }
      ctx.perf.end(this.idSpread);
    }
    // scars: cap + life
    const capS = Math.max(100, (F.capScars as Record<string, number>)[lvl] ?? 4500);
    let guard = 0;
    while (g.nBurnt > capS && guard++ < 64) if (!g.evictOldestBurnt()) break;
    for (let k = 0; k < 8; k++) {
      const t0 = g.oldestBurntT();
      if (t0 < 0 || now - t0 < F.scarLifeS) break;
      g.evictOldestBurnt();
    }
    this.dropFar(cam.x + off.x, cam.z + off.z);

    // clusters, columns, whirl spawns, screams: 2 Hz
    this.clusterT -= dt;
    if (this.clusterT <= 0) {
      this.clusterT = 0.5;
      g.clusters();
      this.smoke.select(g);
      this.maybeWhirl();
      this.screams(now, cam.x + off.x, cam.z + off.z);
    }
    this.whirl.update(dt, this.windX, this.windZ);
    const W = this.whirl;
    if (W.active) {
      this.flames.whirl.set(W.ax - off.x, W.y, W.az - off.z, W.strength);
      this.flames.whirl2.set(W.height, 7 + 5 * W.strength, 3.4, 0);
    }
    this.smoke.setWhirl(W.active, W.ax, W.az, W.y, W.strength);

    // draw data
    ctx.perf.begin(this.idDraw);
    this.flameT -= dt;
    if (this.flamesDirty || this.flameT <= 0 || W.active !== this.whirlDrawn) {
      this.flameT = 0.1;
      this.flamesDirty = false;
      this.whirlDrawn = W.active;
      if (g.nBurning > 0 || W.active) this.flames.rebuild(g, W.active && lvl !== 'low');
      else if (this.flames.count) this.flames.clear();
    }
    this.smoke.update(dt, this.windX, this.windZ);
    this.scars.update();
    ctx.perf.end(this.idDraw);

    if (g.nBurning > 0) this.nearFx(dt, now);
    else {
      this.nearHeat *= Math.exp(-dt * 1.5);
      if (this.embersOn) this.setEmbers(0);
    }
    // the voice: roar of the nearest big fires, the whirl's howl (the sound itself runs in uiUpdate: pause-aware)
    if (g.nClu === 0) this.roarTarget = 0;
    this.roarLvl += (this.roarTarget - this.roarLvl) * Math.min(1, dt * 1.2);
    if (W.active) {
      const dx = W.ax - off.x - cam.x, dz = W.az - off.z - cam.z;
      this.whirlLvl = W.strength / (1 + (dx * dx + dz * dz) / (140 * 140));
    } else this.whirlLvl = 0;
    // 1 Hz: the nearest 3 clusters for the audio (F11)
    this.audioT -= dt;
    if (this.audioT <= 0) {
      this.audioT = 1;
      if (g.nClu > 0) this.audio(cam.x + off.x, cam.z + off.z);
    }
  }
  private whirlDrawn = false;

  /** ≤ damagePerSecond D01 'fire' applies per second, round-robin over the burning cells near the focus. */
  private damageTicks(dt: number, now: number, fax: number, faz: number): void {
    const g = this.grid;
    const F = WILDFIRE;
    const dmg = this.ctx.damage;
    if (!dmg) return;
    this.dmgAcc = Math.min(8, this.dmgAcc + F.damagePerSecond * dt);
    const off = this.ctx.origin.offset;
    let tries = 0;
    while (this.dmgAcc >= 1 && g.nBurning > 0 && tries++ < 32) {
      if (this.dmgCursor >= g.nBurning) this.dmgCursor = 0;
      const i = g.burnList[this.dmgCursor++];
      const ax = g.ix[i] * CELL + HALF, az = g.iz[i] * CELL + HALF;
      if ((ax - fax) ** 2 + (az - faz) ** 2 > 2500 * 2500) continue;
      this.dmgAcc -= 1;
      const span = Math.min(15, Math.max(0, now - g.dmgT[i]));
      g.dmgT[i] = now;
      const I = g.inten[i];
      if (I < 0.05 || span <= 0) continue;
      _tickIn.position.set(ax - off.x, g.y[i] + 1.2, az - off.z);
      _tickIn.radius = F.damageRadius;
      _tickIn.damage = F.damageDps * I * span;
      dmg.apply(_tickIn);
      if (g.kind[i] === K_BUILDING) this.buildingHit(i, I, now);
    }
  }

  /** A burning building: a directed fire hit on its ground floors (≤ 1 per building per second). */
  private buildingHit(i: number, I: number, now: number): void {
    const b = this.grid.bld.get(i);
    const dmg = this.ctx.damage;
    if (!b || !dmg || b.handle.dead) return;
    const id = b.handle.id;
    const last = this.bldT.get(id);
    if (last !== undefined && now - last < 1) return;
    const span = last === undefined ? 1 : Math.min(10, now - last);
    this.bldT.set(id, now);
    const off = this.ctx.origin.offset;
    _p.set(b.ax - off.x, b.base + 2.5, b.az - off.z);
    // still registered (a streamed-out town unregisters its lots)?
    const n = dmg.query(_p, Math.max(b.hw, b.hd) + 2, _hs, BUILDING_KINDS);
    let ok = false;
    for (let k = 0; k < n; k++) if (_hs[k] === b.handle) ok = true;
    if (!ok) return;
    _bldIn.position.copy(_p);
    _bldIn.radius = Math.max(b.hw, b.hd) + 3;
    _bldIn.damage = WILDFIRE.buildingDps * I * span;
    _bldIn.target = b.handle;
    dmg.apply(_bldIn);
    _bldIn.target = undefined; // don't keep the handle alive
  }

  /** ≤ 2 charTrees per frame (forest cells at full blaze, every burnt cell with trees) + ≤ 1 falling tree / 0.7 s. */
  private charTrees(dt: number): void {
    const g = this.grid;
    const T = this.ctx.terrain;
    this.fellT -= dt;
    if (this.fellN > 0 && this.fellT <= 0 && T?.blastTrees) {
      this.fellT = 0.7;
      const i = this.fellQ[--this.fellN];
      if (g.state[i] === S_BURNT) {
        const off = this.ctx.origin.offset;
        try {
          T.blastTrees(_p.set(g.ix[i] * CELL + Math.random() * CELL - off.x, g.y[i], g.iz[i] * CELL + Math.random() * CELL - off.z), 2.6);
        } catch {
          /* terrain not ready */
        }
      }
    }
    if (!T?.charTrees) {
      g.charLen = 0;
      return;
    }
    const off = this.ctx.origin.offset;
    let n = 0;
    while (n < 2 && g.charLen > 0) {
      const i = g.charQ[g.charHead];
      const gen = g.charG[g.charHead];
      g.charHead = (g.charHead + 1) % g.charQ.length;
      g.charLen--;
      if (g.gen[i] !== gen || g.state[i] === S_FREE) continue;
      try {
        T.charTrees(_p.set(g.ix[i] * CELL + HALF - off.x, g.y[i], g.iz[i] * CELL + HALF - off.z), 11.5);
      } catch {
        /* terrain not ready */
      }
      n++;
    }
  }

  /** 1024 cells per frame: anything farther than dropM from the focus goes. */
  private dropFar(fax: number, faz: number): void {
    const g = this.grid;
    if (g.nCells === 0) return;
    const d2 = WILDFIRE.dropM * WILDFIRE.dropM;
    const end = Math.min(g.cap, this.dropCursor + 1024);
    for (let i = this.dropCursor; i < end; i++) {
      if (g.state[i] === S_FREE) continue;
      const dx = g.ix[i] * CELL + HALF - fax, dz = g.iz[i] * CELL + HALF - faz;
      if (dx * dx + dz * dz > d2) g.release(i);
    }
    this.dropCursor = end >= g.cap ? 0 : end;
  }

  // ─────────────────────────────── whirl / screams / audio / near fx ───────────────────────────────

  private maybeWhirl(): void {
    const W = WILDFIRE.whirl;
    if (!this.whirl.ready || this.ctx.quality.level === 'low') return;
    const ws = Math.sqrt(this.windX * this.windX + this.windZ * this.windZ);
    if (ws < W.minWind) return;
    const g = this.grid;
    let best = -1;
    for (let c = 0; c < g.nClu; c++) if (g.cluN[c] >= W.minCells && (best < 0 || g.cluN[c] > g.cluN[best])) best = c;
    if (best < 0) return;
    // one chance in three per check: whirls are an event, not a fixture
    if (Math.random() > 0.33) return;
    this.spawnWhirlIn(best);
  }

  private spawnWhirlIn(c: number): boolean {
    const g = this.grid;
    // the busiest super-cell of that cluster
    let bs = -1;
    for (let s = 0; s < g.nSup; s++) if (g.supC[s] === c && (bs < 0 || g.supN[s] > g.supN[bs])) bs = s;
    const ax = bs >= 0 ? g.supAx[bs] : g.cluAx[c];
    const az = bs >= 0 ? g.supAz[bs] : g.cluAz[c];
    return this.whirl.spawn(ax, az, true);
  }

  /** `burn whirl`: at the largest fire, else ahead. */
  forceWhirl(aheadAx: number, aheadAz: number): string {
    if (this.ctx.quality.level === 'low') return 'error: fire whirls are off on low quality (quality medium)';
    const g = this.grid;
    g.clusters();
    let best = -1;
    for (let c = 0; c < g.nClu; c++) if (best < 0 || g.cluN[c] > g.cluN[best]) best = c;
    if (best >= 0) {
      this.spawnWhirlIn(best);
      return `🌪️ fire whirl spun up in the largest fire (${g.cluN[best]} burning cells, ${Math.round(this.whirl.height)} m tall, ${Math.round(WILDFIRE.whirl.lifeS)} s)`;
    }
    this.igniteAbs(aheadAx, aheadAz, 24, 1, 'command');
    this.whirl.spawn(aheadAx, aheadAz, true);
    return `🌪️ fire whirl spun up ahead (no fire burning: lit one under it)`;
  }

  nearestFire(ax: number, az: number, out: { x: number; z: number }): boolean {
    const g = this.grid;
    let bd = Infinity;
    for (let c = 0; c < g.nClu; c++) {
      const d = (g.cluAx[c] - ax) ** 2 + (g.cluAz[c] - az) ** 2;
      if (d < bd) {
        bd = d;
        out.x = g.cluAx[c];
        out.z = g.cluAz[c];
      }
    }
    return bd < Infinity;
  }

  private screams(now: number, fax: number, faz: number): void {
    const g = this.grid;
    const off = this.ctx.origin.offset;
    for (let c = 0; c < g.nClu; c++) {
      if (g.cluN[c] < 4) continue;
      const cx = g.cluAx[c], cz = g.cluAz[c];
      if ((cx - fax) ** 2 + (cz - faz) ** 2 > 900 * 900) continue;
      const rr = (g.cluR[c] + 150) ** 2;
      let recent = false;
      for (let k = 0; k < 8; k++) {
        if (now - this.screamT[k] < 10 && (this.screamX[k] - cx) ** 2 + (this.screamZ[k] - cz) ** 2 < rr) {
          recent = true;
          break;
        }
      }
      if (recent) continue;
      const k = this.screamK++ % 8;
      this.screamX[k] = cx;
      this.screamZ[k] = cz;
      this.screamT[k] = now;
      _npcEv.position.set(cx - off.x, g.cluY[c] + 1, cz - off.z);
      _npcEv.count = Math.min(12, 2 + Math.round(g.cluN[c] / 10));
      this.ctx.events.emit('npcStartled', _npcEv);
    }
  }

  private audio(fax: number, faz: number): void {
    const g = this.grid;
    const off = this.ctx.origin.offset;
    const o = this.order, od = this.orderD;
    let n = 0;
    for (let c = 0; c < g.nClu; c++) {
      const d = Math.sqrt((g.cluAx[c] - fax) ** 2 + (g.cluAz[c] - faz) ** 2);
      // keep the 3 nearest (sorted insertion into a 3-slot list; the farthest drops out)
      if (n === 3 && d >= od[2]) continue;
      let k = n < 3 ? n : 2;
      while (k > 0 && od[k - 1] > d) {
        o[k] = o[k - 1];
        od[k] = od[k - 1];
        k--;
      }
      o[k] = c;
      od[k] = d;
      if (n < 3) n++;
    }
    let roar = 0;
    for (let k = 0; k < n; k++) {
      const c = o[k];
      roar = Math.max(roar, (Math.min(1, Math.sqrt(g.cluN[c]) / 7) * (0.4 + 0.6 * g.cluI[c])) / (1 + (od[k] * od[k]) / (180 * 180)));
      _cluEv.position.set(g.cluAx[c] - off.x, g.cluY[c] + 2, g.cluAz[c] - off.z);
      _cluEv.intensity = g.cluI[c];
      _cluEv.cells = g.cluN[c];
      _cluEv.distance = od[k];
      this.ctx.events.emit('wildfire.cluster', _cluEv);
    }
    this.roarTarget = roar;
  }

  /** Every frame in every state: the fire's voice (silent while paused / in the garage). */
  uiUpdate(realDt: number): void {
    const st = this.ctx.game.state;
    // T8 hook (ASK-T6-mxqdhkjb): F11 voices the fire (src/audio/cine/FireSounds.ts) → this fallback stays quiet while it runs
    const live = (st === 'driving' || st === 'title' || st === 'menu') && this.ctx.audio.cineFire?.active !== true;
    try {
      this.sound.update(realDt, live ? this.roarLvl : 0, live ? this.nearHeat : 0, live ? this.whirlLvl : 0);
    } catch {
      /* audio not ready */
    }
  }

  /** Smoke puffs, embers and a pooled fire light around the camera (budgeted). */
  private nearFx(dt: number, now: number): void {
    const ctx = this.ctx;
    const g = this.grid;
    const N = WILDFIRE.nearFx;
    const off = ctx.origin.offset;
    const cam = ctx.engine.camera.position;
    const r2 = N.nearM * N.nearM;
    this.smokeAcc = Math.min(2, this.smokeAcc + N.smokePerS * dt);
    this.emberAcc = Math.min(3, this.emberAcc + N.embersPerS * dt * (ctx.quality.level === 'low' ? 0.5 : 1));
    this.lightT -= dt;
    let heat = 0;
    let bestI = -1, bestV = 0;
    const tries = Math.min(g.nBurning, 12);
    for (let t = 0; t < tries; t++) {
      const i = g.burnList[(Math.random() * g.nBurning) | 0];
      const lx = g.ix[i] * CELL + HALF - off.x, lz = g.iz[i] * CELL + HALF - off.z;
      const d2 = (lx - cam.x) ** 2 + (lz - cam.z) ** 2;
      if (d2 > r2) continue;
      const I = g.inten[i];
      heat = Math.max(heat, I * (1 - Math.sqrt(d2) / N.nearM));
      const jx = (Math.random() - 0.5) * CELL, jz = (Math.random() - 0.5) * CELL;
      if (this.smokeAcc >= 1 && I > 0.3) {
        this.smokeAcc -= 1;
        ctx.fx.smoke(_p.set(lx + jx, g.y[i] + (g.kind[i] === K_FOREST ? 12 : 4), lz + jz), 0.7 + 0.8 * I);
      }
      if (this.emberAcc >= 1 && I > 0.2) {
        this.emberAcc -= 1;
        ctx.fx.sparks(_p.set(lx + jx, g.y[i] + 2 + Math.random() * 6, lz + jz), _up, 0.4 + 0.6 * I);
      }
      const v = I / (1 + d2 / 4e4);
      if (v > bestV && d2 < 160 * 160) {
        bestV = v;
        bestI = i;
      }
    }
    // a real (pooled) fire light flickering on the nearest big flames
    if (bestI >= 0 && this.lightT <= 0 && N.lights > 0) {
      this.lightT = 2.6;
      const I = g.inten[bestI];
      if (I > 0.35) {
        ctx.fx.fuelFire?.({
          position: _p.set(g.ix[bestI] * CELL + HALF - off.x, g.y[bestI] + 0.5, g.iz[bestI] * CELL + HALF - off.z),
          size: 3 + 3 * I, duration: 3.4, onWater: false,
        });
      }
    }
    // embers drifting around the camera after dusk near a big fire (env particle override, not on low)
    this.nearHeat += (heat - this.nearHeat) * Math.min(1, dt * 1.5);
    const night = ctx.env.nightFactor ?? 0;
    if (this.nearHeat > 0.08 && night > 0.25 && ctx.quality.level !== 'low') this.setEmbers(Math.min(1, this.nearHeat * 1.6) * Math.min(1, (night - 0.25) / 0.35));
    else if (this.embersOn) this.setEmbers(0);
    void now;
  }

  private setEmbers(w: number): void {
    const env = this.ctx.env;
    if (w > 0) {
      env.setParticleOverride?.(EMBERS, w);
      this.embersOn = true;
    } else {
      env.setParticleOverride?.(null);
      this.embersOn = false;
    }
  }

  // ─────────────────────────────── restore ───────────────────────────────

  clearAll(): void {
    this.buried.clear();
    this.scars?.clear();
    this.grid.clear();
    this.flames?.clear();
    this.smoke?.clear();
    this.whirl.clear();
    this.qHead = this.qLen = 0;
    this.fellN = 0;
    this.bldT.clear();
    this.roarTarget = this.roarLvl = this.whirlLvl = this.nearHeat = 0;
    if (this.embersOn) this.setEmbers(0);
  }

  /** A partial restore near a LOCAL point: those cells go (scars too). */
  clearNear(p: THREE.Vector3, r: number): void {
    const g = this.grid;
    const o = this.ctx.origin.offset;
    const ax = p.x + o.x, az = p.z + o.z;
    const r2 = (Math.max(10, r) + HALF) ** 2;
    for (let i = 0; i < g.cap; i++) {
      if (g.state[i] === S_FREE) continue;
      const dx = g.ix[i] * CELL + HALF - ax, dz = g.iz[i] * CELL + HALF - az;
      if (dx * dx + dz * dz <= r2) g.release(i);
    }
    this.flamesDirty = true;
  }

  /** Counts for `burn stats` / agent state. */
  info(): { burning: number; burnt: number; clusters: number; whirls: number; whirl: boolean; cells: number; queued: number; wind: number; columns: number; scars: number } {
    const s = this.stats;
    return {
      burning: s.burning, burnt: s.burnt, clusters: s.clusters, whirls: s.whirls, whirl: this.whirl.active,
      cells: this.grid.nCells, queued: this.qLen, wind: Math.round(Math.sqrt(this.windX ** 2 + this.windZ ** 2) * 10) / 10,
      columns: this.smoke?.columns ?? 0, scars: this.scars?.n ?? 0,
    };
  }

  /** Is cell state burnt or doused (debug). */
  doused(i: number): boolean {
    return this.grid.state[i] === S_BURNT && (this.grid.flags[i] & F_DOUSED) !== 0;
  }

  dispose(): void {
    for (const off of this.offs) off();
    this.offs.length = 0;
    if (this.embersOn) this.setEmbers(0);
    this.sound.dispose();
    this.flames?.dispose();
    this.smoke?.dispose();
    this.scars?.dispose();
    this.flames = this.smoke = this.scars = null;
    const C = this.ctx;
    if (C.fire === this) C.fire = undefined;
  }
}
