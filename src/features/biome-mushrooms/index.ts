/**
 * B12 · Giant mushroom forest (ring 2): the live module of the mushroom biome (def src/terrain/biomes/defs/b12-mushrooms.ts).
 *  - TRAMPOLINE CAPS (bounce.ts): land on a parasol / bell cap and you are thrown back up at 1.12 × your fall + 4 m/s
 *    (≤ 60 m/s): cars hop cap to cap across the canopy, planes skip off them like stones.
 *  - PUFFBALLS (spores.ts): touch one and it pops into a 40 m spore cloud that drifts for 20 s; a pop sets off the
 *    puffballs around it, so a missile through a field swallows the clearing in green-gold smoke.
 *  - THE CAP SLAM: fell a parasol (giant fell): when its cap slams down, a ring shockwave (F02) + a 300 m burst of
 *    glowing spores.
 * Commands: mushrooms, capgarden, elder, puffs · places: Cap Garden, Elder Parasol, Spore Hollow · Codex B12.
 */
import * as THREE from 'three';
import { CONFIG } from '../../config';
import { len2 } from '../../core/math';
import { reportError } from '../../core/debugOverlay';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import { registerFeature, type FeatureSystem } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerPlace, registerTargetProvider, type PlaceDef } from '../../game/registry';
import { lakesInRect } from '../../terrain/gen/height';
import { biomeIndexOf } from '../../terrain/biomes/registry';
import { newBiomeMix, sampleBiome } from '../../terrain/gen/field';
import type { GiantInfo } from '../../terrain/giants/Giants';
import { FAIRY_BELLS } from '../../terrain/sites/b12Models';
import { landmarkAtCell, landmarkCellMayBe } from '../../terrain/sites/lattice';
import { drain, lazyPlaces, type PlaceSteps } from '../structures/lazyPlaces';
import { parasolsJob, type ParasolInfo } from './parasols';
import type { LandmarkSite } from '../../terrain/sites/types';
import '../../terrain/api';
import '../../terrain/events';
import '../../world/env/api';
import { Boing } from './boing';
import { CapBounce } from './bounce';
import { CFG } from './config';
import { SporeClouds } from './spores';

const NAME = 'mushrooms';
const PUFF = 'mushrooms.puffball';
const MIX = newBiomeMix();
const _p = new THREE.Vector3();
const _v = new THREE.Vector3();
const _c = new THREE.Color(0xc8ff9a);
let idx = -2;

function mushroomsAt(ax: number, az: number): boolean {
  if (idx === -2) idx = biomeIndexOf(NAME);
  if (idx < 0) return false;
  const m = sampleBiome(ax, az, CONFIG.game.seed, MIX);
  return m.a === idx && m.t + m.u < 0.3;
}
const headingOf = (dx: number, dz: number) => Math.round(((Math.atan2(dx, -dz) * 180) / Math.PI + 360) % 360);

class Mushrooms implements FeatureSystem {
  readonly name = NAME;
  readonly bounce: CapBounce;
  readonly spores: SporeClouds;
  readonly boing: Boing;
  near = false;
  private nearT = 0;
  private offs: (() => void)[] = [];
  /** Puffball chain queue: LOCAL x, y, z, time left. */
  private chain: number[] = [];
  private readonly nearBuf: number[] = [];
  /** Felled parasols waiting for their cap to land (ABSOLUTE base, dir, height, age). */
  private falls: { ax: number; az: number; dx: number; dz: number; h: number; t: number }[] = [];
  slams = 0;
  private anchor: { x: number; z: number } | null = null;
  private anchorFrom = { x: NaN, z: NaN };
  private hopN = 0;
  private hopT = 0;
  /** Best hop streak of the session and the highest rebound (m/s). */
  bestRun = 0;
  /** Apex slow-mo: watching for the top of a big hop (s left), then the hold (real s left). */
  private apexArm = 0;
  private apexHold = 0;

  constructor(private ctx: GameContext) {
    this.bounce = new CapBounce(ctx);
    this.spores = new SporeClouds(ctx);
    this.boing = new Boing(ctx);
  }

  init(): void {
    const ctx = this.ctx;
    this.spores.build();
    this.boing.build();
    ctx.terrain?.scatterIntercept?.(PUFF, (b) => {
      this.pop(b.x, b.y, b.z, b.scale * b.sy);
      return true;
    });
    this.bounce.onBounce = (x, y, z, speed, plane) => this.onBounce(x, y, z, speed, plane);
    this.offs.push(
      ctx.events.on('giantFall', (e) => {
        if (e.kind !== 'parasol' && e.kind !== 'bellcluster') return;
        const o = ctx.origin.offset;
        this.falls.push({ ax: e.position.x + o.x, az: e.position.z + o.z, dx: e.dirX, dz: e.dirZ, h: e.height, t: 0 });
        if (this.falls.length > 6) this.falls.shift();
      }),
      ctx.events.on('giantImpact', (e) => this.onGiantImpact(e.position)),
      ctx.events.on('carReset', () => this.endApex()),
      // explosions in the forest throw up glowing spore smoke (the spec's spore-tinted blasts)
      ctx.events.on('blast', (e) => this.onBlast(e.position, e.radius, e.tier, e.source)),
    );
  }

  warmup(): void {
    const m = this.spores.material;
    if (m) warmMaterials(this.ctx, [{ material: m, instanced: true }]);
    const b = this.boing.material;
    if (b) warmMaterials(this.ctx, [{ material: b, instanced: true }]);
  }

  private readonly hereOut = { x: 0, y: 0, z: 0 };
  here(): { x: number; y: number; z: number } {
    const f = this.ctx.control?.active?.focus ?? this.ctx.engine.camera.position;
    this.hereOut.x = f.x + this.ctx.origin.offset.x;
    this.hereOut.y = f.y;
    this.hereOut.z = f.z + this.ctx.origin.offset.z;
    return this.hereOut;
  }

  update(dt: number): void {
    this.nearT -= dt;
    if (this.nearT <= 0) {
      this.nearT = 1;
      this.near = (this.ctx.terrain?.biomeWeightNear?.(NAME, CFG.reach) ?? 0) > 0;
    }
    this.spores.update(dt);
    // the puffball chain
    for (let i = this.chain.length - 4; i >= 0; i -= 4) {
      this.chain[i + 3] -= dt;
      if (this.chain[i + 3] > 0) continue;
      _p.set(this.chain[i], this.chain[i + 1] + 2, this.chain[i + 2]);
      this.chain.splice(i, 4);
      try {
        this.ctx.damage?.apply({ kind: 'explosion', position: _p, radius: 3, impulse: 0, damage: 40, source: 'mushrooms.puff', noDedupe: true, push: false });
      } catch (err) {
        reportError('[mushrooms] puff chain failed', err);
      }
    }
    for (let i = this.falls.length - 1; i >= 0; i--) if ((this.falls[i].t += dt) > 45) this.falls.splice(i, 1);
    if (this.hopT > 0 && (this.hopT -= dt) <= 0) this.hopN = 0;
  }

  postStep(dt: number): void {
    if (this.near) this.bounce.postStep(dt);
  }

  uiUpdate(realDt: number): void {
    this.boing.update(realDt);
    // apex slow-mo: a big hop hangs at the top for a beat (real time)
    if (this.apexArm > 0) {
      this.apexArm -= realDt;
      const ch = this.ctx.vehicle.chassis;
      if (this.ctx.game.mode !== 'car' || !ch || this.ctx.game.state !== 'driving') this.apexArm = 0;
      else if (ch.linvel(_v).y < 2) {
        this.apexArm = 0;
        this.apexHold = CFG.bounce.apexHold;
        this.held = true;
        this.ctx.game.holdTimeScale('mushrooms.apex', CFG.bounce.apexScale);
      }
    }
    if (this.apexHold > 0 && (this.apexHold -= realDt) <= 0) this.endApex();
  }

  private endApex(): void {
    this.apexArm = 0;
    if (this.held) this.ctx.game.holdTimeScale('mushrooms.apex', null);
    this.apexHold = 0;
    this.held = false;
  }
  private held = false;

  // ─────────────────────────────── puffballs ───────────────────────────────

  /** A puffball popped at a LOCAL base point: a spore cloud + the neighbours go next. */
  pop(x: number, y: number, z: number, scale: number): void {
    const ctx = this.ctx;
    const h = 5 * scale;
    this.spores.spawn(x, y + h * 0.4, z, CFG.spores.radius * Math.min(1.4, 0.6 + scale * 0.35));
    _p.set(x, y + h * 0.5, z);
    ctx.fx.dust(_p, 2.5, _c);
    ctx.events.emit('vibrate', { pattern: 30 });
    // chain: the standing puffballs around it pop a beat later
    const n = ctx.terrain?.scatterNear?.(PUFF, _p, CFG.spores.chainR, this.nearBuf, 12) ?? 0;
    for (let k = 0; k < n && this.chain.length < 4 * 48; k++) {
      const bx = this.nearBuf[k * 5], by = this.nearBuf[k * 5 + 1], bz = this.nearBuf[k * 5 + 2];
      if ((bx - x) * (bx - x) + (bz - z) * (bz - z) < 1) continue;
      let queued = false;
      for (let i = 0; i < this.chain.length; i += 4) if (Math.abs(this.chain[i] - bx) < 0.5 && Math.abs(this.chain[i + 2] - bz) < 0.5) queued = true;
      if (!queued) this.chain.push(bx, by, bz, CFG.spores.chainDelay * (0.5 + Math.random()));
    }
  }

  /** `puffs`: pop the nearest puffball field (within 400 m). */
  puffs(): string {
    const ctx = this.ctx;
    return this.puffsAt(ctx.control?.active?.focus ?? ctx.engine.camera.position, 400);
  }

  /** Pop the puffball nearest to a LOCAL point (within r m): its field goes up in a chain. */
  puffsAt(f: THREE.Vector3, r: number): string {
    const ctx = this.ctx;
    const n = ctx.terrain?.scatterNear?.(PUFF, f, r, this.nearBuf, 64) ?? 0;
    if (!n) return `error: no puffballs within ${r} m (biome go mushrooms; the fields sit in the clearings)`;
    let best = 0, bd = Infinity;
    for (let k = 0; k < n; k++) {
      const d = len2(this.nearBuf[k * 5] - f.x, this.nearBuf[k * 5 + 2] - f.z);
      if (d < bd) {
        bd = d;
        best = k;
      }
    }
    const x = this.nearBuf[best * 5], y = this.nearBuf[best * 5 + 1], z = this.nearBuf[best * 5 + 2];
    this.chain.push(x, y, z, 0.05);
    return `popped a puffball ${Math.round(bd)} m away: the field goes up in a chain (${n} puffballs within ${r} m)`;
  }

  // ─────────────────────────────── caps ───────────────────────────────

  private onBounce(x: number, y: number, z: number, speed: number, plane: boolean): void {
    const ctx = this.ctx;
    _p.set(x, y, z);
    ctx.fx.dust(_p, Math.min(3, 0.8 + speed / 20), _c);
    this.hopN++;
    this.hopT = 6;
    if (this.hopN > this.bestRun) this.bestRun = this.hopN;
    this.boing.hit(x, y, z, speed, this.hopN);
    // how high this one goes (ballistic): the toast says it
    const up = Math.round((speed * speed) / 19.62);
    if (this.hopN >= 2 || speed > 30) ctx.events.emit('toast', { text: `🍄 ${plane ? 'SKIP' : 'BOING'} ×${this.hopN} · ${Math.round(speed)} m/s${plane ? '' : ` · ↑${up} m`}`, ms: 1200 });
    ctx.events.emit('vibrate', { pattern: speed > 30 ? [30, 40, 60] : 40 });
    try {
      ctx.cameraRig.shake(Math.min(0.6, 0.12 + speed / 120), 0.35);
    } catch {
      /* optional */
    }
    // the director films a hopping run (from the second hop) or any big launch
    if (this.hopN >= 2 || speed > 32) ctx.events.emit('bigMoment', { position: new THREE.Vector3(x, y + Math.min(60, up * 0.5), z), score: Math.min(2, 0.9 + this.hopN * 0.15 + speed / 120), kind: 'mushrooms.hop', radius: 25 });
    if (!plane && speed >= CFG.bounce.apexSpeed && CFG.bounce.apexHold > 0) this.apexArm = 4;
  }

  private onGiantImpact(pos: THREE.Vector3): void {
    const o = this.ctx.origin.offset;
    const ax = pos.x + o.x, az = pos.z + o.z;
    for (let i = 0; i < this.falls.length; i++) {
      const f = this.falls[i];
      if (len2(ax - f.ax, az - f.az) > f.h * 1.3) continue;
      this.falls.splice(i, 1);
      this.slam(f.ax + f.dx * f.h * 0.88, pos.y, f.az + f.dz * f.h * 0.88, f.h);
      return;
    }
    // a mushroom landmark shattered (fairy ring / arch / Spore Hollow): it goes up in spores
    if (!this.near) return;
    const L = CONFIG.terrain.sites.cell;
    const ci = Math.floor(ax / L), cj = Math.floor(az / L);
    for (let i = ci - 1; i <= ci + 1; i++) {
      for (let j = cj - 1; j <= cj + 1; j++) {
        const s = landmarkAtCell(i, j);
        if (!s || !LM_KIND[s.type.id] || len2(s.ax - ax, s.az - az) > 200 * s.scale) continue;
        if (this.burstDone.has(s.key)) return;
        // only a landmark that really broke (a shelf stair shattering next to an intact ring must not set it off)
        const st = this.ctx.terrain?.giants?.get(s.id.toString(36))?.state;
        if (st !== 'shattered' && st !== 'fallen') continue;
        this.burstDone.add(s.key);
        this.burst(s);
        return;
      }
    }
  }

  private readonly burstDone = new Set<string>();
  private blastT = 0;

  /** A blast in the mushroom forest: a spore cloud over it (≥ 0.4 s apart), sized by the blast. */
  private onBlast(pos: THREE.Vector3, radius: number, tier: string, source: string): void {
    if (!this.near || !CFG.spores.blastSpores || source.startsWith('mushrooms')) return;
    if (tier === 'small' || !(radius > 4)) return;
    const now = performance.now();
    if (now - this.blastT < 400) return;
    const o = this.ctx.origin.offset;
    if (!mushroomsAt(pos.x + o.x, pos.z + o.z)) return;
    this.blastT = now;
    const gy = this.ctx.terrain ? this.ctx.terrain.heightAt(pos.x, pos.z) : pos.y;
    if (pos.y - gy > 60) return; // high in the air: nothing to kick up
    this.spores.spawn(pos.x, gy, pos.z, Math.min(160, Math.max(24, radius * 1.4)), tier === 'nuke' || tier === 'huge' ? 30 : 16);
  }

  /** A mushroom landmark breaks: spore clouds over its whole footprint, the puffballs around pop, a toast. */
  burst(s: LandmarkSite): void {
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    const lx = s.ax - o.x, lz = s.az - o.z;
    const hollow = s.type.id === 'sporeHollow';
    const R = (hollow ? 150 : 120) * s.scale;
    this.spores.spawn(lx, s.ay, lz, R * 0.8, 30);
    for (let k = 0; k < (hollow ? 5 : 3); k++) {
      const a = (k / (hollow ? 5 : 3)) * Math.PI * 2 + s.yaw;
      this.spores.spawn(lx + Math.cos(a) * R * 0.75, s.ay + (hollow ? 10 : 40), lz + Math.sin(a) * R * 0.75, R * 0.55, 26);
    }
    _p.set(lx, s.ay + 4, lz);
    ctx.fx.dust(_p, 6, _c);
    if (hollow) this.puffsAt(_p, 300);
    this.slams++;
    ctx.events.emit('toast', { text: hollow ? '🫧 SPORE HOLLOW ERUPTS' : `🍄 ${s.name.toUpperCase()} GOES UP IN SPORES`, ms: 2200 });
  }

  /** The cap hits the ground (ABSOLUTE x/z): shock ring + a 300 m burst of glowing spores, small mushrooms flattened. */
  slam(ax: number, y: number, az: number, h: number): void {
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    const lx = ax - o.x, lz = az - o.z;
    const gy = ctx.terrain ? ctx.terrain.heightAt(lx, lz) : y;
    _p.set(lx, gy + 2, lz);
    this.slams++;
    try {
      ctx.features.shockwave?.spawn({ position: _p, tier: h > 300 ? 'large' as never : 'medium' as never, reach: Math.min(600, 180 + h), source: 'mushrooms.slam', damage: false });
    } catch {
      /* optional */
    }
    const R = CFG.spores.slamR * Math.min(1.5, 0.6 + h / 400);
    this.spores.spawn(lx, gy, lz, R, 30);
    for (let k = 0; k < 4; k++) {
      const a = (k / 4) * Math.PI * 2 + 0.4;
      this.spores.spawn(lx + Math.cos(a) * R * 0.9, gy, lz + Math.sin(a) * R * 0.9, R * 0.6, 26);
    }
    ctx.fx.dust(_p, 6, _c);
    // the small mushrooms around are flattened (scatter breaks through D01), puffballs inside go too
    try {
      ctx.damage?.apply({ kind: 'explosion', position: _p, radius: Math.min(150, R), impulse: 0, damage: 30, source: 'mushrooms.slam', noDedupe: true, push: false });
    } catch {
      /* optional */
    }
    ctx.events.emit('toast', { text: '🍄 CAP SLAM', ms: 1800 });
  }

  // ─────────────────────────────── places ───────────────────────────────

  anchorNow(): { x: number; z: number } | null {
    const p = this.here();
    if (this.anchor && len2(p.x - this.anchorFrom.x, p.z - this.anchorFrom.z) < 5000) return this.anchor;
    this.anchorFrom.x = p.x;
    this.anchorFrom.z = p.z;
    if (mushroomsAt(p.x, p.z)) this.anchor = { x: p.x, z: p.z };
    else {
      const s = this.ctx.terrain?.findBiome?.(NAME, p.x, p.z);
      this.anchor = s ? { x: s.ax, z: s.az } : null;
    }
    return this.anchor;
  }

  /** Mushroom giants around the anchor (parasols / bells), nearest first. */
  giants(kind: 'parasol' | 'bellcluster' | 'any', n = 60): GiantInfo[] {
    const G = this.ctx.terrain?.giants;
    const a = this.anchorNow();
    if (!G || !a) return [];
    try {
      G.ensureAround(a.x, a.z);
    } catch {
      /* best effort */
    }
    return G.list(n, a.x, a.z).filter((g) => (kind === 'any' ? g.kind === 'parasol' || g.kind === 'bellcluster' : g.kind === kind) && g.state === 'standing' && mushroomsAt(g.ax, g.az));
  }

  elder(): GiantInfo | null {
    const G = this.ctx.terrain?.giants;
    const a = this.anchorNow();
    if (!G || !a) return null;
    try {
      G.ensureAround(a.x, a.z);
    } catch {
      /* best effort */
    }
    return elderOf(G.list(400, a.x, a.z), a.x, a.z);
  }

  /** Two big parasols 150–450 m apart: the hop line (first, next). */
  capLine(): [GiantInfo, GiantInfo] | null {
    return capLineOf(this.giants('parasol', 80));
  }

  sporeHollow(): { x: number; z: number; r: number } | null {
    const a = this.anchorNow();
    return a ? this.sporeHollowAt(a.x, a.z) : null;
  }

  /** The nearest mushroom-forest lake to an ABSOLUTE point (≤ 9 km box). */
  sporeHollowAt(ax: number, az: number): { x: number; z: number; r: number } | null {
    const a = { x: ax, z: az };
    let best: { x: number; z: number; r: number } | null = null;
    let bd = Infinity;
    for (const L of lakesInRect(a.x - 9000, a.z - 9000, a.x + 9000, a.z + 9000, CONFIG.game.seed)) {
      const d = len2(L.x - a.x, L.z - a.z);
      if (d < bd && mushroomsAt(L.x, L.z)) {
        bd = d;
        best = { x: L.x, z: L.z, r: L.R };
      }
    }
    return best;
  }

  /** The nearest mushroom landmark of a type (ABSOLUTE, from the anchor, ≤ 4 cells = 12 km out), or null. */
  landmark(type: B12Kind): LandmarkSite | null {
    const a = this.anchorNow();
    if (!a) return null;
    const out: Partial<Record<B12Kind, LandmarkSite>> = {};
    drain(b12LandmarksJob(a.x, a.z, [type], out));
    return out[type] ?? null;
  }

  status(): Record<string, unknown> {
    return {
      near: this.near,
      bounces: this.bounce.bounces,
      bestBounce: Math.round(this.bounce.best),
      hops: this.hopN,
      bestRun: this.bestRun,
      clouds: this.spores.list.length,
      popped: this.spores.popped,
      slams: this.slams,
    };
  }

  dispose(): void {
    for (const off of this.offs) off();
    this.offs.length = 0;
    this.ctx.terrain?.scatterIntercept?.(PUFF, null);
    this.endApex();
    this.spores.dispose();
    this.boing.dispose();
  }
}

type B12Kind = 'fairyRing' | 'mushroomArch' | 'sporeHollow';
const B12_TYPES: readonly B12Kind[] = ['fairyRing', 'mushroomArch', 'sporeHollow'];

/** Two big parasols 150–450 m apart (the hop line), from a list of parasols nearest first. */
function capLineOf(all: readonly GiantInfo[]): [GiantInfo, GiantInfo] | null {
  const list = all.filter((g) => g.height > 150);
  for (const a of list) {
    let best: GiantInfo | null = null;
    let bd = Infinity;
    for (const b of list) {
      if (b === a) continue;
      const d = len2(b.ax - a.ax, b.az - a.az);
      if (d > 150 && d < 450 && d < bd && Math.abs(b.height - a.height) < 140) {
        bd = d;
        best = b;
      }
    }
    if (best) return [a, best];
  }
  return null;
}

/** The nearest ≥ 400 m parasol to (ax, az). */
function elderOf(list: readonly GiantInfo[], ax: number, az: number): GiantInfo | null {
  let best: GiantInfo | null = null;
  let bd = Infinity;
  for (const g of list) {
    if (g.kind !== 'parasol' || g.height < 400) continue;
    const d = len2(g.ax - ax, g.az - az);
    if (d < bd) {
      bd = d;
      best = g;
    }
  }
  return best;
}

/**
 * The nearest landmark of each type (ABSOLUTE, ≤ 4 cells = 12 km out, rings outward) into `out`. ASK-T1-mxrac92h:
 * one ring scan for every type, cells that surely hold none of them are skipped (no settle), `yield` after each
 * computed cell (a cold one = 100–200 ms: a lazyPlaces step each).
 */
function* b12LandmarksJob(ax: number, az: number, types: readonly B12Kind[], out: Partial<Record<B12Kind, LandmarkSite>>): Generator<void, void, void> {
  const L = CONFIG.terrain.sites.cell;
  const ci = Math.floor(ax / L), cj = Math.floor(az / L);
  const bd: Partial<Record<B12Kind, number>> = {};
  for (let k = 0; k <= 4; k++) {
    for (let i = ci - k; i <= ci + k; i++) {
      for (let j = cj - k; j <= cj + k; j++) {
        if (Math.max(Math.abs(i - ci), Math.abs(j - cj)) !== k) continue;
        if (!landmarkCellMayBe(i, j, types)) continue;
        const s = landmarkAtCell(i, j);
        yield;
        if (!s) continue;
        const t = s.type.id as B12Kind;
        if (!types.includes(t)) continue;
        const d = len2(s.ax - ax, s.az - az);
        if (d < (bd[t] ?? Infinity)) {
          bd[t] = d;
          out[t] = s;
        }
      }
    }
    if (types.every((t) => out[t] && (bd[t] ?? Infinity) <= k * L)) break;
  }
}
const LM_KIND: Record<string, boolean> = { fairyRing: true, mushroomArch: true, sporeHollow: true };

/** Model space (x, z) of a landmark → ABSOLUTE (yaw about +Y, scale). */
function lmPoint(s: LandmarkSite, x: number, z: number, out: { x: number; z: number }): { x: number; z: number } {
  const c = Math.cos(s.yaw), n = Math.sin(s.yaw);
  out.x = s.ax + (x * c + z * n) * s.scale;
  out.z = s.az + (-x * n + z * c) * s.scale;
  return out;
}

let sys: Mushrooms | null = null;
let gctx: GameContext | null = null;

registerFeature({
  name: NAME,
  ids: ['B12'],
  slot: 'preVehicle',
  create: (ctx) => {
    gctx = ctx;
    return (sys = new Mushrooms(ctx));
  },
});

// ─────────────────────────────── commands ───────────────────────────────

function go(ctx: GameContext, x: number, z: number, agl: number, heading: number, extra: string, what: string): string {
  const r = ctx.commands.exec(`teleport at ${Math.round(x)} ${Math.round(z)} agl ${Math.round(agl)} heading ${Math.round(heading)}${extra}`);
  return r.startsWith('error') ? r : `${what} · ${r}`;
}

function capgarden(ctx: GameContext, args: string[]): string {
  const S = sys;
  if (!S) return 'error: mushrooms is off';
  const line = S.capLine();
  if (!line) return 'error: no line of big parasols found near the mushroom forest (biome go mushrooms first)';
  const [a, b] = line;
  const dx = b.ax - a.ax, dz = b.az - a.az;
  const d = len2(dx, dz) || 1;
  // above the first cap, a little before its centre, rolling toward the next one: drop, BOING, hop across
  const x = a.ax - (dx / d) * 30, z = a.az - (dz / d) * 30;
  const agl = a.height + (Number(args[0]) || 35);
  const spd = Math.round(Math.min(40, Math.max(14, d / 9)));
  return go(ctx, x, z, agl, headingOf(dx, dz), ` speed ${spd} exact`, `cap garden: ${Math.round(a.height)} m parasol, the next cap ${Math.round(d)} m ahead (drop on it: BOING ×1.12 per hop)`);
}

function mushroomsCmd(args: string[], _raw: string, ctx: GameContext): string {
  const S = sys;
  if (!S) return 'error: mushrooms is off';
  const sub = args[0] ?? 'status';
  if (sub === 'status') return JSON.stringify(S.status());
  if (sub === 'go') return ctx.commands.exec(`biome go mushrooms ${args.slice(1).join(' ')}`.trim());
  if (sub === 'hollow' || sub === 'sporehollow') {
    const lm = S.landmark('sporeHollow');
    if (lm) {
      // outside the front gap of the rim, facing in (drive in among the glowing pools)
      const p = lmPoint(lm, 0, 210, { x: 0, z: 0 });
      return go(ctx, p.x, p.z, 3, headingOf(lm.ax - p.x, lm.az - p.z), '', `${lm.name}: a crater of glowing pools with a 50 m puffball in the middle (bouncy) · puffs`);
    }
    const h = S.sporeHollow();
    if (!h) return 'error: no spore hollow near the mushroom forest';
    return go(ctx, h.x - h.r - 90, h.z, 3, 90, '', 'Spore Hollow');
  }
  if (sub === 'clear') {
    S.spores.clear();
    return 'spore clouds cleared';
  }
  if (sub === 'slam') {
    const p = S.here();
    S.slam(p.x + 120, ctx.engine.camera.position.y, p.z, 260);
    return 'cap slam 120 m east of you';
  }
  return 'error: mushrooms [status] | go [agl N] [jet|car] | hollow | clear | slam';
}

registerAgentCommand('mushrooms', mushroomsCmd, 'mushrooms [status] · {bounces, bestBounce, clouds, popped, slams} · mushrooms go [agl N] [jet|car] · mushrooms hollow (Spore Hollow) · mushrooms slam (a cap-slam spore burst next to you) · mushrooms clear', { feature: NAME, aliases: ['mushroom'] });
registerAgentCommand('capgarden', (args, _raw, ctx) => capgarden(ctx, args), 'capgarden [drop m = 35] · your car above a big parasol cap rolling toward the next one: the caps are trampolines (×1.12 + 4 m/s per hop, ≤ 60 m/s); then turbo on; gas', { feature: NAME });
registerAgentCommand(
  'elder',
  (args, _raw, ctx) => {
    const S = sys;
    if (!S) return 'error: mushrooms is off';
    const e = S.elder();
    if (!e) return 'error: no Elder Parasol near the mushroom forest (biome go mushrooms first)';
    const sub = args[0] ?? 'go';
    if (sub === 'fell') return ctx.commands.exec(`giant fell ${e.id} ${args[1] ?? ''}`.trim());
    if (sub === 'top' || sub === 'land') return go(ctx, e.ax, e.az, e.height + 40, 0, ' exact', `the Elder Parasol cap (${Math.round(e.height)} m)`);
    // 900 m out, level with the cap
    const x = e.ax - 900, z = e.az + 300;
    return go(ctx, x, z, Number(args[1]) || Math.round(e.height * 0.7), headingOf(e.ax - x, e.az - z), ' jet', `the Elder Parasol: ${Math.round(e.height)} m, id ${e.id} (elder fell = giant fell ${e.id})`);
  },
  'elder [go [agl]] · fly at the Elder Parasol (a 450 m mushroom, a 360 m bouncy cap) · elder top (drop onto its cap) · elder fell [n|e|s|w] (fell it: the cap slams down in a ring shockwave + spore burst)',
  { feature: NAME },
);
function fairyring(ctx: GameContext, args: string[]): string {
  const S = sys;
  if (!S) return 'error: mushrooms is off';
  const lm = S.landmark('fairyRing');
  if (!lm) return 'error: no fairy ring within 12 km of the mushroom forest (biome go mushrooms first)';
  // above the tallest bell, rolling toward the next one round the ring: BOING, hop, hop round the circle
  let k = 0;
  for (let i = 1; i < FAIRY_BELLS.length; i++) if (FAIRY_BELLS[i].top > FAIRY_BELLS[k].top) k = i;
  const b = FAIRY_BELLS[k];
  const nb = FAIRY_BELLS[(k + 1) % FAIRY_BELLS.length];
  const p = lmPoint(lm, b.x, b.z, { x: 0, z: 0 });
  const q = lmPoint(lm, nb.x, nb.z, { x: 0, z: 0 });
  const drop = Number(args[0]) || 35;
  return go(ctx, p.x, p.z, b.top * lm.scale + drop, headingOf(q.x - p.x, q.z - p.z), ' speed 12 exact', `${lm.name}: a ring of 7 bell caps, you are ${drop} m above the tallest (${Math.round(b.top * lm.scale)} m); every bell is a trampoline`);
}

function arch(ctx: GameContext, args: string[]): string {
  const S = sys;
  if (!S) return 'error: mushrooms is off';
  const lm = S.landmark('mushroomArch');
  if (!lm) return 'error: no mushroom arch within 12 km of the mushroom forest (biome go mushrooms first)';
  const sub = args[0] ?? 'fly';
  if (sub === 'top') return go(ctx, lm.ax, lm.az, 250 * lm.scale + 40, 0, ' exact', `${lm.name}: dropping onto its cap (bouncy)`);
  if (sub === 'car' || sub === 'drive') {
    const p = lmPoint(lm, 0, 420, { x: 0, z: 0 });
    return go(ctx, p.x, p.z, 3, headingOf(lm.ax - p.x, lm.az - p.z), ' speed 25', `${lm.name}: drive under the cap between the two stems`);
  }
  // a jet 1.4 km out on the arch's axis, at the gap's height: thread the needle
  const p = lmPoint(lm, 0, 1400, { x: 0, z: 0 });
  return go(ctx, p.x, p.z, Math.round(Number(args[1]) || 95 * lm.scale), headingOf(lm.ax - p.x, lm.az - p.z), ' jet', `${lm.name}: fly through between the stems, under the ${Math.round(230 * lm.scale)} m cap`);
}

registerAgentCommand('fairyring', (args, _raw, ctx) => fairyring(ctx, args), 'fairyring [drop m = 35] · your car above the tallest bell of the nearest fairy ring (7 bell caps in a 260 m ring), rolling toward the next: hop round the ring', { feature: NAME, aliases: ['fairy'] });
registerAgentCommand('mushroomarch', (args, _raw, ctx) => arch(ctx, args), 'mushroomarch [fly [agl] | car | top] · the nearest mushroom arch (two stems leaning into one 230 m cap): fly a jet through it, drive under it, or drop on its bouncy cap', { feature: NAME, aliases: ['sporearch'] });
registerAgentCommand('puffs', () => sys?.puffs() ?? 'error: mushrooms is off', 'puffs · pops the nearest puffball within 400 m: the whole field goes up in a chain of spore clouds', { feature: NAME, aliases: ['puffballs'] });

registerTargetProvider((words) => {
  const S = sys;
  if (!S) return null;
  const w = words.join(' ');
  if (/\belder\b/.test(w)) {
    const e = S.elder();
    return e ? { x: e.ax, z: e.az, name: 'the Elder Parasol' } : null;
  }
  if (/\bfairy( ring)?\b/.test(w)) {
    const s = S.landmark('fairyRing');
    return s ? { x: s.ax, z: s.az, name: s.name } : null;
  }
  if (/\bmushroom arch\b/.test(w)) {
    const s = S.landmark('mushroomArch');
    return s ? { x: s.ax, z: s.az, name: s.name } : null;
  }
  if (/\bspore hollow\b/.test(w)) {
    const s = S.landmark('sporeHollow');
    return s ? { x: s.ax, z: s.az, name: s.name } : null;
  }
  if (/\b(cap ?garden|caps?)\b/.test(w)) {
    const l = S.capLine();
    return l ? { x: l[0].ax, z: l[0].az, name: 'the cap garden' } : null;
  }
  return null;
});

registerAgentState(NAME, () => sys?.status() ?? { near: false });

// ─────────────────────────────── Teleport → places ───────────────────────────────

// ASK-T1-mxrac92h: answered from the cache; a new region is searched in ctx.tasks steps after the arrival (lazyPlaces):
// the anchor, the parasol cells one by one (no giants.ensureAround), one ring scan for the three landmark types.
function* mushroomPlaceSteps(ctx: GameContext, fx: number, fz: number): PlaceSteps {
  let a: { x: number; z: number } | null = null;
  if (mushroomsAt(fx, fz)) a = { x: fx, z: fz };
  else {
    const s = ctx.terrain?.findBiome?.(NAME, fx, fz);
    if (s) a = { x: s.ax, z: s.az };
  }
  if (!a) return [];
  yield;
  const out: PlaceDef[] = [];
  const all: ParasolInfo[] = [];
  yield* parasolsJob(ctx, a.x, a.z, 9000, all);
  const line = capLineOf(all.filter((g) => mushroomsAt(g.ax, g.az)).slice(0, 80));
  if (line) {
    const [g, h] = line;
    const dx = h.ax - g.ax, dz = h.az - g.az, d = len2(dx, dz) || 1;
    out.push({ id: 'mushrooms.capgarden', name: 'Cap Garden', icon: '🍄', category: 'biome', feature: NAME, ax: g.ax - (dx / d) * 30, az: g.az - (dz / d) * 30, ring: 2, blurb: 'drop onto a 200 m cap and hop across (capgarden)', arrive: { agl: g.height + 35, speed: 18, heading: headingOf(dx, dz) } });
  }
  const e = elderOf(all, a.x, a.z);
  if (e) out.push({ id: 'mushrooms.elder', name: 'Elder Parasol', icon: '🍄', category: 'biome', feature: NAME, ax: e.ax - 900, az: e.az + 300, ring: 2, blurb: `${Math.round(e.height)} m, the biggest cap in the world (elder)`, arrive: { agl: Math.round(e.height * 0.7), heading: headingOf(900, -300) } });
  yield;
  const lm: Partial<Record<B12Kind, LandmarkSite>> = {};
  yield* b12LandmarksJob(a.x, a.z, B12_TYPES, lm);
  const fr = lm.fairyRing;
  if (fr) {
    const b = FAIRY_BELLS[2];
    const p = lmPoint(fr, b.x, b.z, { x: 0, z: 0 });
    out.push({ id: 'mushrooms.fairyring', name: 'Fairy Ring', icon: '🍄', category: 'biome', feature: NAME, ax: p.x, az: p.z, ring: 2, blurb: `${fr.name}: 7 bouncy bell caps in a ring (fairyring)`, arrive: { agl: Math.round(b.top * fr.scale + 35), speed: 12 } });
  }
  const ar = lm.mushroomArch;
  if (ar) {
    const p = lmPoint(ar, 0, 1400, { x: 0, z: 0 });
    out.push({ id: 'mushrooms.arch', name: 'Mushroom Arch', icon: '🍄', category: 'biome', feature: NAME, ax: p.x, az: p.z, ring: 2, blurb: `${ar.name}: two stems, one cap: fly through it (mushroomarch)`, arrive: { agl: Math.round(95 * ar.scale), heading: headingOf(ar.ax - p.x, ar.az - p.z) } });
  }
  const sh = lm.sporeHollow;
  if (sh) {
    const p = lmPoint(sh, 0, 210, { x: 0, z: 0 });
    out.push({ id: 'mushrooms.hollow', name: 'Spore Hollow', icon: '🫧', category: 'biome', feature: NAME, ax: p.x, az: p.z, ring: 2, blurb: `${sh.name}: glowing pools, a giant puffball, puffball fields (puffs)`, arrive: { agl: 3, heading: headingOf(sh.ax - p.x, sh.az - p.z) } });
  } else {
    yield;
    const s = sys?.sporeHollowAt(a.x, a.z) ?? null;
    if (s) out.push({ id: 'mushrooms.hollow', name: 'Spore Hollow', icon: '🫧', category: 'biome', feature: NAME, ax: s.x - s.r - 90, az: s.z, ring: 2, blurb: 'glowing ponds, puffball fields (puffs)', arrive: { agl: 3, heading: 90 } });
  }
  return out;
}
registerPlace(lazyPlaces({ feature: NAME, reuse: 5000, maxAge: 60, ready: (ctx) => !!sys && !!ctx.origin, steps: mushroomPlaceSteps }));

// ─────────────────────────────── God menu + Codex ───────────────────────────────

const run = (cmd: string) => () => {
  const ctx = gctx;
  if (!ctx) return;
  const r = ctx.commands.run(cmd);
  if (typeof r === 'string' && r.startsWith('error')) ctx.events.emit('toast', { text: r.slice(7), ms: 2600 });
};
registerGodItem({ id: 'mushrooms.capgarden', tab: 'world', section: 'Mushroom forest', label: 'Cap hopping (car above a cap)', icon: '🍄', feature: NAME, kind: 'button', onPress: run('capgarden'), command: 'capgarden' });
registerGodItem({ id: 'mushrooms.elder', tab: 'world', section: 'Mushroom forest', label: 'Fly at the Elder Parasol', icon: '🛩️', feature: NAME, kind: 'button', onPress: run('elder'), command: 'elder' });
registerGodItem({ id: 'mushrooms.elderfell', tab: 'world', section: 'Mushroom forest', label: 'Fell the Elder Parasol (cap slam)', icon: '🪓', feature: NAME, kind: 'button', onPress: run('elder fell'), command: 'elder fell' });
registerGodItem({ id: 'mushrooms.fairyring', tab: 'world', section: 'Mushroom forest', label: 'Hop round a fairy ring', icon: '🧚', feature: NAME, kind: 'button', onPress: run('fairyring'), command: 'fairyring' });
registerGodItem({ id: 'mushrooms.arch', tab: 'world', section: 'Mushroom forest', label: 'Fly through the mushroom arch', icon: '🌉', feature: NAME, kind: 'button', onPress: run('mushroomarch'), command: 'mushroomarch' });
registerGodItem({ id: 'mushrooms.hollow', tab: 'world', section: 'Mushroom forest', label: 'Spore Hollow (drive in)', icon: '🫧', feature: NAME, kind: 'button', onPress: run('mushrooms hollow'), command: 'mushrooms hollow' });
registerGodItem({ id: 'mushrooms.puffs', tab: 'world', section: 'Mushroom forest', label: 'Pop the nearest puffball field', icon: '🫧', feature: NAME, kind: 'button', onPress: run('puffs'), command: 'puffs' });

registerCodex({
  id: 'B12',
  title: 'Giant mushroom forest',
  pitch: '400 m mushrooms with trampoline caps: bounce cars and planes across the canopy.',
  category: 'Biomes',
  feature: NAME,
  controls: {
    pc: 'No new keys. Tab → Teleport → Biomes → Mushroom forest, or Places → Cap Garden / Fairy Ring / Mushroom Arch / Elder Parasol / Spore Hollow. Tab → World → Mushroom forest (cap hopping, fairy ring, arch fly-through, fell the Elder).',
    pad: 'GOD → Teleport → Places → Cap Garden / Fairy Ring. GOD → World → Mushroom forest.',
    phone: '☰ GOD → Teleport → Places → Cap Garden / Fairy Ring. ☰ GOD → World → Mushroom forest.',
  },
  tryIt: 'day; capgarden; wait 2; turbo on; gas',
});

