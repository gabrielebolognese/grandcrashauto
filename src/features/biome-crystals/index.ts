/**
 * B13 · Crystal fields (ring 2): the live module of the crystal biome (def src/terrain/biomes/defs/b13-crystals.ts).
 *  - BRITTLE COLOSSI: a blast at the foot of a crystal giant cracks it; ~0.5 s later it bursts (W04 shatter).
 *  - SHARD RAIN (shards.ts): a shattered crystal falls as up to 600 glittering shards for ~6 s over ~200 m + 3–5 big
 *    chunks per prism, D01 hits on whatever is under it, then a glitter carpet for 60 s. No physics bodies.
 *  - RESONANCE CHAIN (resonance.ts): the shatter sends a visible hum ring across every crystal surface; crystals
 *    within 400 m crack after 0.5 + d / 160 s and the big ones shatter in turn (depth ≤ 4, ≤ 40 breaks per chain).
 *  - PRISM LIGHT (prism.ts): at dawn and dusk the nearest crystals throw rainbow shafts across the plateau.
 *  - SINGING ARCHES (arches.ts): crystal arches over the roads every 1.2–1.8 km ring a note as you pass under them.
 *  - LIGHTNING RODS: storm bolts favour the tallest crystal within 2 km: it charges violet for 3 s, then a shard nova.
 * Commands: crystals, prism, archroad, resonate · places: Prism Valley, Arch Road · Codex B13.
 */
import * as THREE from 'three';
import { CONFIG } from '../../config';
import { reportError } from '../../core/debugOverlay';
import { len2 } from '../../core/math';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import { registerFeature, type FeatureSystem } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerPlace, registerTargetProvider, type PlaceDef } from '../../game/registry';
import { biomeIndexOf } from '../../terrain/biomes/registry';
import { newBiomeMix, sampleBiome } from '../../terrain/gen/field';
import { GIANT_MODELS } from '../../terrain/giants/models';
import type { GiantInfo } from '../../terrain/giants/Giants';
import type { TargetOffer } from '../stormstrike/Targeting';
import { lazyPlaces, type PlaceSteps } from '../structures/lazyPlaces';
import '../../terrain/api';
import '../../terrain/events';
import { RoadArches } from './arches';
import { CrystalBridges } from './bridge';
import { CrystalMines } from './mine';
import { Observatories } from './observatory';
import { CFG } from './config';
import { PrismShafts } from './prism';
import { Pulses } from './pulses';
import { CRYSTAL_KINDS, isCrystalKind, Resonance } from './resonance';
import { ShardRain } from './shards';
import { CrystalSound } from './sound';

const NAME = 'crystals';
const BIOME_KEY = 'crystals';
const MIX = newBiomeMix();
let idx = -2;
const _p = new THREE.Vector3();
const _v = new THREE.Vector3();
const _q = new THREE.Vector3();
const _n = new THREE.Vector3(0, 1, 0);

/** Crystal biome dominant at an ABSOLUTE point. */
function crystalsAt(ax: number, az: number): boolean {
  if (idx === -2) idx = biomeIndexOf(BIOME_KEY);
  if (idx < 0) return false;
  const m = sampleBiome(ax, az, CONFIG.game.seed, MIX);
  return m.a === idx && m.t + m.u < 0.35;
}
const headingOf = (dx: number, dz: number) => Math.round(((Math.atan2(dx, -dz) * 180) / Math.PI + 360) % 360);

export interface CrystalsApi {
  readonly near: boolean;
  status(): Record<string, unknown>;
  /** Crack + shatter the nearest crystal giant (a colossus first) within 3 km of the focus: starts a chain. */
  resonate(): string;
}
declare module '../../game/features' {
  interface FeatureMap {
    crystals: CrystalsApi;
  }
}

interface Crack {
  id: string;
  t: number;
  t0: number;
  dx: number;
  dz: number;
  leaned: boolean;
}
interface Charge {
  id: string;
  x: number;
  y: number;
  z: number;
  t: number;
  life: number;
  sparkT: number;
}

class Crystals implements FeatureSystem, CrystalsApi {
  readonly name = NAME;
  near = false;
  private nearT = 0;
  private offs: (() => void)[] = [];
  sound!: CrystalSound;
  pulses!: Pulses;
  shards!: ShardRain;
  resonance!: Resonance;
  prism!: PrismShafts;
  arches!: RoadArches;
  bridges!: CrystalBridges;
  mines!: CrystalMines;
  observatories!: Observatories;
  private cracks: Crack[] = [];
  private charging: Charge[] = [];
  private novaIds = new Set<string>();
  private rodsAt = -1e9;
  private installed: unknown = null;
  private segBuf: number[] = [];
  private ready = false;
  stats = { shatters: 0, novas: 0, brittle: 0, rods: 0 };

  constructor(private ctx: GameContext) {}

  init(): void {
    const ctx = this.ctx;
    this.sound = new CrystalSound(ctx);
    this.pulses = new Pulses();
    this.shards = new ShardRain(ctx, this.sound);
    this.resonance = new Resonance(ctx, this.pulses, this.sound);
    this.prism = new PrismShafts(ctx);
    this.arches = new RoadArches(ctx, this.pulses, this.sound);
    this.arches.onBurst = (segs, x, y, z, h, key) => this.archBurst(segs, x, y, z, h, key);
    this.bridges = new CrystalBridges(ctx, this.shards, this.pulses, this.sound);
    this.mines = new CrystalMines(ctx, this.shards, this.pulses, this.sound);
    this.observatories = new Observatories(ctx, { giants: (ax, az) => this.crystalGiants(ax, az, 80), crack: (g, dx, dz, delay) => this.crack(g, dx, dz, delay) }, this.shards, this.pulses, this.sound);
    ctx.ui.addButton({
      id: 'crystals.lens',
      slot: 'context',
      label: 'Fire the crystal lens',
      icon: '🔭',
      modes: ['car', 'foot', 'plane'],
      priority: 2,
      visible: () => !!this.observatories?.nearOne,
      onPress: () => {
        const o = this.observatories?.nearOne;
        if (!o) return;
        const r = this.observatories.fire(o);
        ctx.events.emit('toast', { text: r.startsWith('error') ? r.slice(7) : `🔭 ${r}`, ms: 2400 });
      },
    });
    ctx.engine.scene.add(this.shards.mesh, this.prism.mesh, this.arches.mesh);
    this.offs.push(
      ctx.events.on('giantShatter', (e) => this.onGiantShatter(e)),
      ctx.events.on('damage.hit', (e) => this.onDamageHit(e.input)),
      ctx.events.on('strike', (e) => this.onStrike(e.position)),
      ctx.events.on('impact', (e) => {
        // B13-b: a car slamming into a body-backed chunk at speed bursts it into shards
        const d = e.other?.data as { crystalChunk?: number } | undefined;
        if (d && typeof d.crystalChunk === 'number' && e.speed >= CFG.shards.bodies.shatterSpeed) this.shards.shatterChunk(d.crystalChunk);
        // B13-b: ramming an ore cart derails it (or bursts it at speed)
        const mc = e.other?.data as { mineCart?: number; mine?: string } | undefined;
        if (mc && typeof mc.mineCart === 'number' && mc.mine) this.mines.hitCart(mc.mine, mc.mineCart, e.speed);
      }),
      ctx.events.on('originShift', (e) => this.onOriginShift(e.delta.x, e.delta.z)),
      ctx.events.on('damage.restored', (e) => {
        if (!e.near) this.restore(); // a partial restore near one site keeps the rest broken
      }),
      ctx.events.on('physicsBudget.cleanup', (e) => {
        if (!e.owner || e.owner === NAME) this.shards.clear();
      }),
    );
    this.ready = true;
  }

  warmup(): void {
    if (!this.ready) return;
    warmMaterials(this.ctx, [
      { material: this.shards.material, instanced: 'color' },
      { material: this.arches.material, instanced: 'color', shadow: true },
      { material: this.prism.material, instanced: true },
      { material: this.bridges.material, shadow: true },
      { material: this.bridges.slabMaterial, instanced: true, shadow: true },
      { material: this.mines.crystalMat, shadow: true },
      { material: this.mines.crystalMat, instanced: true, shadow: true },
      { material: this.mines.vc, instanced: true, shadow: true },
      { material: this.observatories.crystalMat, shadow: true },
      { material: this.observatories.beamMat },
    ]);
  }

  // ─────────────────────────────── per frame ───────────────────────────────

  update(dt: number): void {
    if (!this.ready) return;
    this.nearT -= dt;
    if (this.nearT <= 0) {
      this.nearT = 1;
      this.near = (this.ctx.terrain?.biomeWeightNear?.(BIOME_KEY, CFG.reach) ?? 0) > 0;
      if (this.near) this.installRods();
    }
    this.pulses.update(dt);
    this.shards.update(dt);
    this.resonance.update(dt);
    this.prism.update(dt, this.near);
    this.arches.update(dt, this.near);
    this.bridges.update(dt, this.near);
    this.mines.update(dt, this.near);
    this.observatories.update(dt, this.near);
    if (this.cracks.length) this.stepCracks(dt);
    if (this.charging.length) this.stepCharges(dt);
    if (this.near) this.humPass(dt);
  }

  private humT = 0;
  private humId = '';
  /** Everything hums as you pass: the nearest crystal giant you go by rings its own soft note + a ring of light. */
  private humPass(dt: number): void {
    this.humT -= dt;
    if (this.humT > 0) return;
    this.humT = 0.35;
    const speed = this.arches.speed;
    if (speed < 8) return;
    const G = this.ctx.terrain?.giants;
    const f = this.ctx.control?.active?.focus ?? this.ctx.engine.camera.position;
    if (!G) return;
    let list: GiantInfo[] = [];
    try {
      list = G.near(f.x, f.z, 140);
    } catch {
      return;
    }
    const off = this.ctx.origin.offset;
    for (const g of list) {
      if (g.state !== 'standing' || !isCrystalKind(g.kind)) continue;
      const d = len2(g.ax - off.x - f.x, g.az - off.z - f.z);
      if (d > g.radius + 35 || f.y > g.ay + g.height + 30) continue;
      if (g.id === this.humId) return;
      this.humId = g.id;
      let h = 0;
      for (let i = 0; i < g.id.length; i++) h = (h * 31 + g.id.charCodeAt(i)) >>> 0;
      const NOTES = [392, 440, 523.25, 587.33, 659.25, 783.99];
      const f0 = NOTES[h % NOTES.length] * (g.height > 150 ? 0.5 : 1);
      this.sound.bell(f0, Math.min(0.7, 0.25 + speed / 120), 3.2, Math.min(1, speed / 70));
      this.pulses.ring(g.ax - off.x, g.az - off.z, 50, 1.2, h % 2 ? 0x5ff0ff : 0xff4fd8, 1.6, 10);
      return;
    }
  }

  // ─────────────────────────────── shatter → rain + chain ───────────────────────────────

  /** The crystal segments of a giant (LOCAL a → b + radius) from its model parts and pose. */
  private segsOfGiant(kind: string, lx: number, ly: number, lz: number, yaw: number, scale: number, out: number[]): number[] {
    out.length = 0;
    const m = GIANT_MODELS[kind];
    if (!m) return out;
    const c = Math.cos(yaw);
    const s = Math.sin(yaw);
    let o = 0;
    for (const p of m.parts) {
      if (!p.crystal || !p.a || !p.b || (p.k !== 'tube' && p.k !== 'cone')) continue;
      out[o] = lx + (p.a[0] * c + p.a[2] * s) * scale;
      out[o + 1] = ly + p.a[1] * scale;
      out[o + 2] = lz + (-p.a[0] * s + p.a[2] * c) * scale;
      out[o + 3] = lx + (p.b[0] * c + p.b[2] * s) * scale;
      out[o + 4] = ly + p.b[1] * scale;
      out[o + 5] = lz + (-p.b[0] * s + p.b[2] * c) * scale;
      out[o + 6] = (p.r0 ?? 4) * scale * (p.k === 'cone' ? 0.6 : 1);
      o += 7;
    }
    return out;
  }

  private onGiantShatter(e: { id: string; kind: string; position: THREE.Vector3; height: number; radius: number; yaw: number; scale: number; dirX: number; dirZ: number }): void {
    if (!isCrystalKind(e.kind)) return;
    try {
      const p = _q.copy(e.position); // W04's shared temp: copy it
      const segs = this.segsOfGiant(e.kind, p.x, p.y, p.z, e.yaw, e.scale, this.segBuf);
      const nova = this.novaIds.delete(e.id);
      const count = CFG.shards.per100 * Math.max(0.3, e.height / 100);
      this.shards.burst(segs, nova ? count * 1.3 : count, e.dirX, e.dirZ, nova, Math.min(36, 3 + Math.round(e.height / 12)));
      this.flash(p.x, p.y + e.height * 0.4, p.z, e.height, nova ? 0x8a5aff : 0x9af4ff);
      this.stats.shatters++;
      this.resonance.onShatter(e.id, e.kind, p.x, p.y, p.z, e.height);
    } catch (err) {
      reportError('[crystals] shatter failed', err);
    }
  }

  /** The crystal explosion look: a cyan (violet) flash, the crash, a shake when close. */
  private flash(x: number, y: number, z: number, height: number, _color: number): void {
    const ctx = this.ctx;
    const cam = ctx.engine.camera.position;
    const d = len2(x - cam.x, z - cam.z);
    ctx.fx.flash?.(x, y, z, 2.5 + Math.min(4, height / 80), 0.45, Math.max(150, height * 2.5));
    this.sound.shatter(d, Math.min(1, height / 300));
    if (d < 1500) ctx.cameraRig.shake(Math.min(0.8, (height / 300) * (1 - d / 1500)), 0.9);
  }

  private archBurst(segs: number[], x: number, y: number, z: number, h: number, key: string): void {
    this.shards.burst(segs, CFG.shards.per100 * 0.8, 0, 0, false, 9);
    this.flash(x, y + h * 0.5, z, h, 0xff4fd8);
    this.resonance.onShatter(`arch.${key}`, 'colossus', x, y, z, h);
    this.ctx.events.emit('toast', { text: '💎 Crystal arch shattered', ms: 1600 });
  }

  // ─────────────────────────────── brittle feet ───────────────────────────────

  private onDamageHit(inp: { position: THREE.Vector3; radius: number; kind: string; source?: string }): void {
    if (!this.near || !this.ready) return;
    const B = CFG.brittle;
    const k = inp.kind;
    if (k !== 'explosion' && k !== 'beam' && k !== 'crush' && k !== 'shake') return;
    const src = inp.source ?? '';
    if (src.startsWith('giant.') || src.startsWith('crystals.')) return;
    const r = inp.radius ?? 0;
    if (!(r >= B.minRadius)) return;
    const p = inp.position;
    if (k === 'explosion' || k === 'beam') {
      this.arches.blastAt(p, r);
      this.shards.blastChunks(p, r);
      this.bridges.blastAt(p, r);
      this.mines.blastAt(p, r);
    }
    if (!B.on) return;
    const G = this.ctx.terrain?.giants;
    if (!G) return;
    let list: GiantInfo[] = [];
    try {
      list = G.near(p.x, p.z, r * B.reachK + 90);
    } catch {
      return;
    }
    const off = this.ctx.origin.offset;
    for (const g of list) {
      if (g.state !== 'standing' || !isCrystalKind(g.kind)) continue;
      const dx = g.ax - off.x - p.x;
      const dz = g.az - off.z - p.z;
      const d = len2(dx, dz);
      if (d > r * B.reachK + g.radius) continue;
      if (p.y > g.ay + g.height * B.heightShare + r) continue;
      this.crack(g, d > 1 ? dx / d : 1, d > 1 ? dz / d : 0, B.crack);
    }
  }

  /** Crack a crystal giant: a ping, a flash of light on it, then (after `delay` s) it bursts. */
  crack(g: GiantInfo, dx: number, dz: number, delay: number): boolean {
    if (this.cracks.some((c) => c.id === g.id)) return false;
    this.cracks.push({ id: g.id, t: delay, t0: delay, dx, dz, leaned: false });
    // it cracks and starts to lean away from the blow
    this.ctx.terrain?.giants?.lean(g.id, dx, dz, 0.022);
    const off = this.ctx.origin.offset;
    const x = g.ax - off.x;
    const z = g.az - off.z;
    this.pulses.charge(x, z, Math.max(30, g.radius * 1.6), delay + 0.05, 0xffffff, 2.4);
    const cam = this.ctx.engine.camera.position;
    this.sound.crack(len2(x - cam.x, z - cam.z));
    this.ctx.damage?.debris.burst(_p.set(x, g.ay + Math.min(20, g.height * 0.1), z), { count: 8, size: 1.2, look: 'crystal', speed: 12 });
    this.stats.brittle++;
    return true;
  }

  private stepCracks(dt: number): void {
    const G = this.ctx.terrain?.giants;
    for (let i = this.cracks.length - 1; i >= 0; i--) {
      const c = this.cracks[i];
      c.t -= dt;
      if (!c.leaned && c.t < c.t0 * 0.5) {
        c.leaned = true;
        G?.lean(c.id, c.dx, c.dz, 0.06);
      }
      if (c.t > 0) continue;
      this.cracks.splice(i, 1);
      try {
        if (!G?.breakNow(c.id, c.dx, c.dz, false)) G?.lean(c.id, 0, 0, 0);
      } catch (err) {
        reportError('[crystals] crack break failed', err);
      }
    }
  }

  // ─────────────────────────────── lightning rods ───────────────────────────────

  private readonly provider = (x: number, z: number, _R: number, offer: TargetOffer): void => {
    if (!this.near || !CFG.rods.on) return;
    const G = this.ctx.terrain?.giants;
    if (!G) return;
    const cool = performance.now() / 1000 - this.rodsAt < 15;
    let list: GiantInfo[] = [];
    try {
      list = G.near(x, z, CFG.rods.range);
    } catch {
      return;
    }
    const off = this.ctx.origin.offset;
    let n = 0;
    for (const g of list) {
      if (g.state !== 'standing' || !isCrystalKind(g.kind) || g.height < 40) continue;
      const gx = g.ax - off.x;
      const gz = g.az - off.z;
      const d = len2(gx - x, gz - z);
      // the tallest crystal within 2 km wins over the open ground (cooling down: only as a tall thing)
      const mul = cool ? 1 : Math.max(CFG.rods.mul, (0.5 * d + 40) / g.height);
      offer(gx, g.ay + g.height, gz, g.height, mul, null);
      if (++n >= 12) break;
    }
  };

  private installRods(): void {
    const S = this.ctx.features.stormstrike as { targeting?: { providers: unknown[] } } | undefined;
    if (!S || this.installed === S) return;
    const list = S.targeting?.providers as ((x: number, z: number, R: number, offer: TargetOffer) => void)[] | undefined;
    if (!list) return;
    if (!list.includes(this.provider)) list.push(this.provider);
    this.installed = S;
  }

  private onStrike(p: THREE.Vector3): void {
    if (!this.near || !CFG.rods.on) return;
    const G = this.ctx.terrain?.giants;
    if (!G || performance.now() / 1000 - this.rodsAt < 15) return;
    let list: GiantInfo[] = [];
    try {
      list = G.near(p.x, p.z, 200);
    } catch {
      return;
    }
    const off = this.ctx.origin.offset;
    for (const g of list) {
      if (g.state !== 'standing' || !isCrystalKind(g.kind)) continue;
      const top = g.ay + g.height;
      if (len2(g.ax - off.x - p.x, g.az - off.z - p.z) > g.radius + 60 || Math.abs(p.y - top) > Math.max(50, g.height * 0.35)) continue;
      this.charge(g);
      return;
    }
  }

  /** A crystal drinks the lightning: violet for `charge` s, then a shard nova. */
  private charge(g: GiantInfo): void {
    if (this.charging.some((c) => c.id === g.id)) return;
    const off = this.ctx.origin.offset;
    const life = CFG.rods.charge;
    const c: Charge = { id: g.id, x: g.ax - off.x, y: g.ay + g.height, z: g.az - off.z, t: 0, life, sparkT: 0 };
    this.charging.push(c);
    this.rodsAt = performance.now() / 1000;
    this.pulses.charge(c.x, c.z, Math.max(60, g.radius * 2.6), life, 0x8a5aff, 3.4);
    const cam = this.ctx.engine.camera.position;
    this.sound.charge(len2(c.x - cam.x, c.z - cam.z), life);
    this.ctx.events.emit('toast', { text: '⚡ The crystal drinks the lightning…', ms: 2200 });
    this.stats.rods++;
  }

  private stepCharges(dt: number): void {
    const G = this.ctx.terrain?.giants;
    for (let i = this.charging.length - 1; i >= 0; i--) {
      const c = this.charging[i];
      c.t += dt;
      c.sparkT -= dt;
      if (c.sparkT <= 0) {
        c.sparkT = 0.12 + Math.random() * 0.2;
        this.ctx.fx.sparks(_p.set(c.x + (Math.random() - 0.5) * 8, c.y - Math.random() * 30, c.z + (Math.random() - 0.5) * 8), _n, 0.6 + c.t / c.life);
      }
      if (c.t < c.life) continue;
      this.charging.splice(i, 1);
      this.novaIds.add(c.id);
      let ok = false;
      try {
        ok = !!G?.breakNow(c.id, 0, 0, true);
      } catch (err) {
        reportError('[crystals] nova failed', err);
      }
      if (!ok) {
        this.novaIds.delete(c.id);
        continue;
      }
      this.stats.novas++;
      try {
        this.ctx.damage?.apply({ position: _v.set(c.x, c.y - 20, c.z), radius: 40, impulse: 14000, kind: 'explosion', damage: 320, source: 'crystals.nova' });
      } catch (err) {
        reportError('[crystals] nova blast failed', err);
      }
      this.ctx.events.emit('toast', { text: '⚡💎 SHARD NOVA', ms: 1800 });
    }
  }

  // ─────────────────────────────── commands / api ───────────────────────────────

  focusAbs(): { x: number; y: number; z: number } {
    const f = this.ctx.control?.active?.focus ?? this.ctx.engine.camera.position;
    const o = this.ctx.origin.offset;
    return { x: f.x + o.x, y: f.y, z: f.z + o.z };
  }

  /** Crystal giants around an ABSOLUTE point (standing), nearest first; colossi only when `big`. */
  crystalGiants(ax: number, az: number, n = 80, big = false): GiantInfo[] {
    const G = this.ctx.terrain?.giants;
    if (!G) return [];
    try {
      G.ensureAround(ax, az);
    } catch {
      /* best effort */
    }
    return G.list(n, ax, az).filter((g) => g.state === 'standing' && (big ? g.kind === 'colossus' : isCrystalKind(g.kind)));
  }

  resonate(): string {
    const f = this.focusAbs();
    const list = this.crystalGiants(f.x, f.z, 120).filter((g) => g.distance < 3000);
    const g = list.find((q) => q.kind === 'colossus') ?? list[0];
    if (!g) return 'error: no crystal giant within 3 km (biome go crystals or prism go first)';
    const d = len2(g.ax - f.x, g.az - f.z) || 1;
    this.crack(g, (g.ax - f.x) / d, (g.az - f.z) / d, 0.6);
    const around = list.filter((q) => q.id !== g.id && len2(q.ax - g.ax, q.az - g.az) < CFG.resonance.radius).length;
    return `resonating: ${g.kind} ${g.id} (${Math.round(g.height)} m, ${Math.round(d)} m away) bursts in 0.6 s · ${around} crystal giants within ${CFG.resonance.radius} m will ring (chain ≤ ${CFG.resonance.maxBreaks})`;
  }

  /** Rod demo: a bolt into the tallest crystal near you (or the charge straight away without E03). */
  rodDemo(): string {
    const f = this.focusAbs();
    const list = this.crystalGiants(f.x, f.z, 60).filter((g) => g.distance < CFG.rods.range && g.height >= 40);
    if (!list.length) return 'error: no tall crystal within 2 km';
    let best = list[0];
    for (const g of list) if (g.height > best.height) best = g;
    this.rodsAt = -1e9;
    const off = this.ctx.origin.offset;
    const S = this.ctx.features.stormstrike as { strike?(o: { to: THREE.Vector3; superbolt?: boolean; source?: string }): boolean } | undefined;
    const ok = S?.strike?.({ to: _p.set(best.ax - off.x, best.ay + best.height, best.az - off.z), superbolt: true, source: 'crystals.rod' }) ?? false;
    if (!ok || !this.charging.some((c) => c.id === best.id)) this.charge(best);
    return `lightning rod: ${best.kind} ${best.id} (${Math.round(best.height)} m) charges violet for ${CFG.rods.charge} s, then a shard nova`;
  }

  /** Prism Valley: the colossus with the most crystal giants around it near the crystal anchor. */
  prismValley(fromX: number, fromZ: number): { g: GiantInfo; around: number } | null {
    let ax = fromX;
    let az = fromZ;
    if (!crystalsAt(ax, az)) {
      const s = this.ctx.terrain?.findBiome?.(BIOME_KEY, ax, az);
      if (!s) return null;
      ax = s.ax;
      az = s.az;
    }
    const all = this.crystalGiants(ax, az, 160);
    let best: { g: GiantInfo; around: number } | null = null;
    for (const g of all) {
      if (g.kind !== 'colossus' || !crystalsAt(g.ax, g.az)) continue;
      let around = 0;
      for (const q of all) if (q !== g && len2(q.ax - g.ax, q.az - g.az) < 600) around++;
      const score = around - len2(g.ax - ax, g.az - az) / 2000;
      if (!best || score > best.around - len2(best.g.ax - ax, best.g.az - az) / 2000) best = { g, around };
    }
    return best;
  }

  status(): Record<string, unknown> {
    if (!this.ready) return { near: false };
    return {
      near: this.near,
      shards: this.shards.stats,
      resonance: this.resonance.stats,
      prism: this.prism.stats,
      arches: this.arches.stats,
      bridges: this.bridges.stats,
      mines: this.mines.stats,
      observatories: this.observatories.stats,
      pulses: this.pulses.active,
      ...this.stats,
      charging: this.charging.length,
    };
  }

  // ─────────────────────────────── lifecycle ───────────────────────────────

  private onOriginShift(dx: number, dz: number): void {
    if (!this.ready) return;
    this.shards.shift(dx, dz);
    this.pulses.shift(dx, dz);
    this.prism.onOriginShift();
    this.arches.onOriginShift();
    for (const c of this.charging) {
      c.x -= dx;
      c.z -= dz;
    }
  }

  private restore(): void {
    this.resonance.clear();
    this.arches.restore();
    this.bridges.restore();
    this.mines.restore();
    this.observatories.restore();
    this.cracks.length = 0;
    this.charging.length = 0;
    this.novaIds.clear();
  }

  dispose(): void {
    for (const off of this.offs) off();
    this.offs.length = 0;
    const list = (this.installed as { targeting?: { providers: unknown[] } } | null)?.targeting?.providers;
    if (list) {
      const i = list.indexOf(this.provider);
      if (i >= 0) list.splice(i, 1);
    }
    this.installed = null;
    if (!this.ready) return;
    this.pulses.clear();
    this.shards.dispose();
    this.prism.dispose();
    this.arches.dispose();
    this.bridges.dispose();
    this.mines.dispose();
    this.observatories.dispose();
    this.ready = false;
  }
}

let sys: Crystals | null = null;
let gctx: GameContext | null = null;

registerFeature({
  name: NAME,
  ids: ['B13'],
  slot: 'fx',
  create: (ctx) => {
    gctx = ctx;
    return (sys = new Crystals(ctx));
  },
});

// ─────────────────────────────── commands ───────────────────────────────

function go(ctx: GameContext, x: number, z: number, agl: number, heading: number, extra: string, what: string): string {
  const r = ctx.commands.exec(`teleport at ${Math.round(x)} ${Math.round(z)} agl ${Math.round(agl)} heading ${Math.round(heading)}${extra}`);
  return r.startsWith('error') ? r : `${what} · ${r}`;
}

function prismGo(ctx: GameContext, args: string[]): string {
  const S = sys;
  if (!S) return 'error: crystals is off';
  const f = S.focusAbs();
  const v = S.prismValley(f.x, f.z);
  if (!v) return 'error: no crystal colossus found (the crystal fields are ring 2, ~120 km south-west)';
  const { g, around } = v;
  // across the low sun's shafts: 60° round from the anti-sun side, 650 m out, facing the colossus
  const sun = GLOBAL_UNIFORMS.uSunDir.value;
  let a = len2(sun.x, sun.z) > 0.1 ? Math.atan2(-sun.z, -sun.x) : Math.PI / 4;
  a += Math.PI / 3;
  const air = args.includes('air');
  const D = air ? 1100 : 650;
  const x = g.ax + Math.cos(a) * D;
  const z = g.az + Math.sin(a) * D;
  return go(ctx, x, z, air ? Math.round(g.height * 0.6) : 2, headingOf(g.ax - x, g.az - z), '', `Prism Valley: a ${Math.round(g.height)} m crystal colossus ${D} m ahead, ${around} crystal giants within 600 m (resonate shatters it)`);
}

function archroad(ctx: GameContext, args: string[]): string {
  const S = sys;
  if (!S) return 'error: crystals is off';
  const spd = Number(args[args.indexOf('speed') + 1]) || 40;
  const near = S.arches.nearest(6);
  const f = S.focusAbs();
  let best: (typeof near)[number] | null = null;
  for (const a of near) if (!best || len2(a.ax - f.x, a.az - f.z) < len2(best.ax - f.x, best.az - f.z)) best = a;
  if (best) {
    const tx = Math.sin(best.yaw);
    const tz = Math.cos(best.yaw);
    return go(ctx, best.rx, best.rz, 1, headingOf(tx, tz), ` speed ${spd} exact`, `Arch Road: a ${Math.round(46 * best.scale)} m crystal arch ahead, more every 1.2–1.8 km (each rings a note; faster = a higher chord)`);
  }
  const r = ctx.commands.exec(`drive style crystal speed ${spd}`);
  return r.startsWith('error') ? r : `on a crystal road (arches every 1.2–1.8 km appear as the road streams in; archroad again = the run-up to the nearest) · ${r}`;
}

function crystalsCmd(args: string[], _raw: string, ctx: GameContext): string {
  const S = sys;
  if (!S) return 'error: crystals is off';
  const sub = args[0] ?? 'status';
  if (sub === 'status') return JSON.stringify(S.status());
  if (sub === 'go') return ctx.commands.exec(`biome go crystals ${args.slice(1).join(' ')}`.trim());
  if (sub === 'rod' || sub === 'lightning') return S.rodDemo();
  if (sub === 'rain') {
    // a shard rain above the focus (filming): a 220 m column of crystal bursting overhead
    const f = ctx.control?.active?.focus ?? ctx.engine.camera.position;
    const segs = [f.x, f.y + 120, f.z, f.x + 6, f.y + 340, f.z + 4, 14, f.x - 30, f.y + 90, f.z + 20, f.x - 40, f.y + 220, f.z + 30, 9];
    S.shards.burst(segs, 420, 0, 0, false, 8);
    S.sound.shatter(200, 1);
    return 'shard rain: 220 m of crystal bursting overhead (shards fall for ~7 s, 60 s of glitter on the ground)';
  }
  if (sub === 'arch') {
    if (args[1] === 'break') {
      const a = S.arches.nearest(1)[0];
      if (!a) return 'error: no crystal arch near (archroad)';
      S.arches.burst(a.key);
      return `crystal arch ${a.key} shattered`;
    }
    return JSON.stringify(S.arches.nearest(8).map((a) => ({ key: a.key, ax: Math.round(a.ax), az: Math.round(a.az), h: Math.round(46 * a.scale), note: Math.round(a.note) })));
  }
  if (sub === 'clear') {
    S.shards.clear();
    return 'shards cleared';
  }
  if (sub === 'bridge') return bridgeCmd(ctx, args.slice(1));
  return 'error: crystals [status|go|rain|rod|arch [break]|bridge [go|break|collapse]|clear]';
}

/** The nearest crystal bridge site (ABSOLUTE) from the focus, searching around the crystal anchor when far. */
function nearestBridge(ctx: GameContext): ReturnType<CrystalBridges['near']>[number] | null {
  const S = sys;
  if (!S?.bridges) return null;
  let { x, z } = S.focusAbs();
  let list = S.bridges.near(x, z, 14000);
  if (!list.length) {
    const b = ctx.terrain?.findBiome?.(BIOME_KEY, x, z);
    if (!b) return null;
    x = b.ax;
    z = b.az;
    list = S.bridges.near(x, z, 30000);
  }
  return list[0] ?? null;
}

function bridgeCmd(ctx: GameContext, args: string[]): string {
  const S = sys;
  if (!S) return 'error: crystals is off';
  const sub = args[0] ?? 'go';
  if (sub === 'go') {
    const b = nearestBridge(ctx);
    if (!b) return 'error: no crystal bridge found (crystal gorges are in the crystal fields, ring 2: biome go crystals first)';
    const spd = Number(args[args.indexOf('speed') + 1]) || 30;
    const a = S.bridges.approach(b, -1);
    return go(ctx, a.x, a.z, 1, headingOf(a.dx, a.dz), ` speed ${spd} exact`, `The singing bridge: 200 m of crystal over a 150 m gorge, 150 m ahead (every slab rings a note; shoot a slab, blow the arch: bridge collapse)`);
  }
  const f = S.focusAbs();
  const live = S.bridges?.nearest(f.x, f.z);
  if (!live || len2(live.site.ax - f.x, live.site.az - f.z) > 3000) return 'error: no crystal bridge within 3 km (crystals bridge go)';
  if (sub === 'break') {
    S.bridges.breakMiddle(live);
    return 'the middle slab of the crystal bridge bursts (a gap to jump)';
  }
  if (sub === 'collapse' || sub === 'arch') {
    S.bridges.breakArch(live);
    return 'the crystal arch shatters: the middle of the deck falls into the gorge';
  }
  if (sub === 'status') return JSON.stringify(S.bridges.stats);
  return 'error: crystals bridge [go [speed N]|break|collapse|status]';
}

function mineCmd(ctx: GameContext, args: string[]): string {
  const S = sys;
  if (!S?.mines) return 'error: crystals is off';
  const sub = args[0] ?? 'go';
  let { x, z } = S.focusAbs();
  if (sub === 'go') {
    let list = S.mines.lattice.near(x, z, 12000, [], true);
    if (!list.length) {
      const b = ctx.terrain?.findBiome?.(BIOME_KEY, x, z);
      if (!b) return 'error: no crystal fields found';
      x = b.ax;
      z = b.az;
      list = S.mines.lattice.near(x, z, 16000, [], true);
    }
    const m = list[0];
    if (!m) return 'error: no crystal mine near the crystal anchor (try biome go crystals, then crystalmine go)';
    const v = S.mines.viewOf(m);
    return go(ctx, v.x, v.z, 1, headingOf(v.dx, v.dz), '', 'The crystal mine: ore carts heaped with glowing crystal roll out of the mountain on a rail loop (ram one; blast the portals for a cave-in)');
  }
  const live = S.mines.nearestLive(x, z);
  if (!live || len2(live.site.ax - x, live.site.az - z) > 3000) return 'error: no crystal mine within 3 km (crystalmine go)';
  if (sub === 'derail') return `${S.mines.derailAll(live)} ore carts thrown off the rails`;
  if (sub === 'cavein' || sub === 'collapse' || sub === 'blast') {
    S.mines.caveIn(live);
    return 'cave-in: the portals collapse, crystal erupts from the mountain, the headframe topples';
  }
  if (sub === 'status') return JSON.stringify(S.mines.stats);
  return 'error: crystalmine [go|derail|cavein|status]';
}

function obsCmd(ctx: GameContext, args: string[]): string {
  const S = sys;
  if (!S?.observatories) return 'error: crystals is off';
  const sub = args[0] ?? 'go';
  let { x, z } = S.focusAbs();
  if (sub === 'go') {
    let list = S.observatories.lattice.near(x, z, 12000, [], true);
    if (!list.length) {
      const b = ctx.terrain?.findBiome?.(BIOME_KEY, x, z);
      if (!b) return 'error: no crystal fields found';
      x = b.ax;
      z = b.az;
      list = S.observatories.lattice.near(x, z, 18000, [], true);
    }
    const o = list[0];
    if (!o) return 'error: no observatory near the crystal anchor (try biome go crystals, then observatory go)';
    const v = S.observatories.viewOf(o);
    return go(ctx, v.x, v.z, 1, headingOf(v.dx, v.dz), '', 'The crystal observatory: its dome turns, its crystal lens studies the sky (observatory fire: it shatters the nearest crystal colossus)');
  }
  const live = S.observatories.nearestLive(x, z);
  if (!live || len2(live.site.ax - x, live.site.az - z) > 3000) return 'error: no observatory within 3 km (observatory go)';
  if (sub === 'fire' || sub === 'shoot') {
    if (args[1] === 'me') {
      const f = ctx.control?.active?.focus ?? ctx.engine.camera.position;
      return S.observatories.fire(live, f.clone().add(new THREE.Vector3(10, 0, 6)));
    }
    return S.observatories.fire(live);
  }
  if (sub === 'wreck' || sub === 'blast') {
    S.observatories.wreck(live);
    return 'the observatory is wrecked: the lens bursts, the dome blows off and tumbles down the mesa';
  }
  if (sub === 'status') return JSON.stringify(S.observatories.stats);
  return 'error: observatory [go|fire [me]|wreck|status]';
}

function prismCmd(args: string[], _raw: string, ctx: GameContext): string {
  const S = sys;
  if (!S) return 'error: crystals is off';
  const sub = args[0] ?? 'status';
  if (sub === 'go') return prismGo(ctx, args.slice(1));
  if (sub === 'force') {
    S.prism.force = args[1] !== 'off';
    return `prism shafts ${S.prism.force ? 'forced on (any hour, still off at night / low quality)' : 'back to dawn / dusk'}`;
  }
  if (sub === 'status') return JSON.stringify({ ...S.prism.stats, force: S.prism.force, hours: CFG.prism.hours });
  if (sub === 'top' || sub === 'landmark') {
    // The Prism (W05 landmark): you, 12 m above its flat top facet ~400 m up
    const G = ctx.terrain?.giants;
    if (!G) return 'error: no giants';
    let { x: ax, z: az } = S.focusAbs();
    if (!crystalsAt(ax, az)) {
      const b = ctx.terrain?.findBiome?.(BIOME_KEY, ax, az);
      if (!b) return 'error: no crystal fields found';
      ax = b.ax;
      az = b.az;
    }
    try {
      G.ensureAround(ax, az, true);
    } catch {
      /* best effort */
    }
    const g = G.list(400, ax, az, 'extra').find((q) => q.kind === 'lm.prism' && q.state === 'standing');
    if (!g) return 'error: no Prism within reach (it stands in some crystal valleys: try prism go, then prism top)';
    return go(ctx, g.ax, g.az, g.height + 12, 0, '', `The Prism: a ${Math.round(g.height)} m clear crystal, you are on its top facet (resonate from up here)`);
  }
  return 'error: prism [go [air]|top|force [off]|status]';
}

registerAgentCommand('crystals', crystalsCmd, 'crystals [status] · {near, shards, resonance, prism, arches, bridges…} · crystals go [agl N] (biome go crystals) · crystals rain (a shard rain bursting overhead) · crystals rod (a bolt into the tallest crystal: violet charge 3 s, shard nova) · crystals arch [break] (nearest arches / shatter one) · crystals bridge [go [speed N]|break|collapse] (the singing bridge over a crystal gorge: on the approach / burst the middle slab / blow the arch, the deck falls into the gorge) · crystals clear', { feature: NAME, aliases: ['crystal'] });
registerAgentCommand('crystalmine', (args, _raw, ctx) => mineCmd(ctx, args), 'crystalmine [go|derail|cavein|status] · go: beside the rail loop of the nearest crystal mine, looking at the portals (ore carts heaped with glowing crystal roll round for ever) · derail: every visible cart thrown off the rails, spilling glowing ore · cavein: the portals collapse, a geyser of crystal erupts from the mountain, the headframe topples', { feature: NAME });
registerAgentCommand('observatory', (args, _raw, ctx) => obsCmd(ctx, args), 'observatory [go|fire [me]|wreck|status] · go: 130 m from the nearest crystal-fields observatory, facing its dome · fire: the dome swings to the nearest crystal giant within 2.5 km, the crystal lens charges 2 s and its beam cracks it (it bursts, the resonance chain rolls out); fire me = a near miss on you · wreck: the lens bursts, the dome blows off and tumbles (shoot it yourself: it fires back first)', { feature: NAME });
registerAgentCommand('crystalbridge', (args, _raw, ctx) => bridgeCmd(ctx, args), 'crystalbridge [go [speed N]|break|collapse|status] · the singing crystal bridge over a 150 m gorge (same as crystals bridge …)', { feature: NAME });
registerAgentCommand('prism', prismCmd, 'prism go [air] · Prism Valley: on the ground 650 m from the crystal colossus with the most crystals round it (air = 1.1 km out at 60 % of its height) · prism top (12 m above the flat top facet of The Prism, the 400 m landmark crystal) · prism force [off] (rainbow shafts at any hour) · prism status', { feature: NAME });
registerAgentCommand('archroad', (args, _raw, ctx) => archroad(ctx, args), 'archroad [speed N = 40] · your car on a crystal road, ~300 m before the nearest singing arch (each arch rings a note as you pass under, the chord climbs with your speed); far from one: drive style crystal first', { feature: NAME });
registerAgentCommand('resonate', () => sys?.resonate() ?? 'error: crystals is off', 'resonate · cracks the nearest crystal colossus within 3 km: it bursts into a shard rain and its hum sets off the crystals around it (a chain of ≤ 40 breaks rolling out at 160 m/s)', { feature: NAME });

registerTargetProvider((words, ctx) => {
  const S = sys;
  if (!S) return null;
  const w = words.join(' ');
  if (!/\b(prism|colossus|crystal)\b/.test(w)) return null;
  const f = ctx.control?.active?.focus ?? ctx.engine.camera.position;
  const o = ctx.origin.offset;
  const list = S.crystalGiants(f.x + o.x, f.z + o.z, 60, /\b(prism|colossus)\b/.test(w));
  const g = list[0];
  return g ? { x: g.ax, z: g.az, name: `the ${Math.round(g.height)} m crystal ${g.kind === 'colossus' ? 'colossus' : 'spire'}` } : null;
});

registerAgentState(NAME, () => sys?.status() ?? { near: false });

// ─────────────────────────────── Teleport → places ───────────────────────────────

function* crystalPlaceSteps(ctx: GameContext, fx: number, fz: number): PlaceSteps {
  const S = sys;
  if (!S) return [];
  const out: PlaceDef[] = [];
  let a: { x: number; z: number } | null = null;
  if (crystalsAt(fx, fz)) a = { x: fx, z: fz };
  else {
    const s = ctx.terrain?.findBiome?.(BIOME_KEY, fx, fz);
    if (s) a = { x: s.ax, z: s.az };
  }
  if (!a) return out;
  yield;
  // the colossi W04 already knows near the anchor (no synchronous giants job here); else the anchor itself
  const G = ctx.terrain?.giants;
  const off = ctx.origin.offset;
  let best: GiantInfo | null = null;
  let bestN = -1;
  if (G) {
    let list: GiantInfo[] = [];
    try {
      list = G.near(a.x - off.x, a.z - off.z, 6000);
    } catch {
      list = [];
    }
    for (const g of list) {
      if (g.kind !== 'colossus' || g.state !== 'standing') continue;
      let n = 0;
      for (const q of list) if (q !== g && isCrystalKind(q.kind) && len2(q.ax - g.ax, q.az - g.az) < 600) n++;
      if (n > bestN) {
        bestN = n;
        best = g;
      }
    }
  }
  if (best) out.push({ id: 'crystals.prism', name: 'Prism Valley', icon: '💎', category: 'biome', feature: NAME, ax: best.ax + 460, az: best.az + 460, ring: 2, blurb: `a ${Math.round(best.height)} m crystal colossus, ${bestN} crystals round it (resonate)`, arrive: { agl: 2, heading: headingOf(-460, -460) } });
  else out.push({ id: 'crystals.prism', name: 'Prism Valley', icon: '💎', category: 'biome', feature: NAME, ax: a.x, az: a.z, ring: 2, blurb: 'crystal colossi on a pale plateau (prism go: the densest valley)', arrive: { agl: 120 } });
  yield;
  const br = S.bridges?.near(a.x, a.z, 14000)[0];
  if (br) {
    const ap = S.bridges.approach(br, -1);
    out.push({ id: 'crystals.bridge', name: 'Singing Bridge', icon: '🌉', category: 'biome', feature: NAME, ax: ap.x, az: ap.z, ring: 2, blurb: 'a crystal bridge over a 150 m gorge: every slab rings a note (crystalbridge collapse)', arrive: { agl: 1, speed: 30, heading: headingOf(ap.dx, ap.dz) } });
  }
  yield;
  const mine = S.mines?.lattice.near(a.x, a.z, 12000)[0];
  if (mine) {
    const v = S.mines.viewOf(mine);
    out.push({ id: 'crystals.mine', name: 'Crystal Mine', icon: '⛏️', category: 'biome', feature: NAME, ax: v.x, az: v.z, ring: 2, blurb: 'ore carts of glowing crystal on a rail loop out of the mountain (crystalmine cavein)', arrive: { agl: 1, heading: headingOf(v.dx, v.dz) } });
  }
  yield;
  const obs = S.observatories?.lattice.near(a.x, a.z, 14000)[0];
  if (obs) {
    const v = S.observatories.viewOf(obs);
    out.push({ id: 'crystals.observatory', name: 'Crystal Observatory', icon: '🔭', category: 'biome', feature: NAME, ax: v.x, az: v.z, ring: 2, blurb: 'a research observatory whose crystal lens fires a beam (observatory fire)', arrive: { agl: 1, heading: headingOf(v.dx, v.dz) } });
  }
  yield;
  const arch = S.arches.nearest(1)[0];
  if (arch) out.push({ id: 'crystals.archroad', name: 'Arch Road', icon: '🌈', category: 'road', feature: NAME, ax: arch.rx, az: arch.rz, ring: 2, blurb: 'singing crystal arches over the road (archroad)', arrive: { agl: 1, speed: 40, heading: headingOf(Math.sin(arch.yaw), Math.cos(arch.yaw)) } });
  return out;
}
registerPlace(lazyPlaces({ feature: NAME, reuse: 4000, maxAge: 60, ready: (ctx) => !!sys && !!ctx.origin, steps: crystalPlaceSteps }));

// ─────────────────────────────── God menu + Codex ───────────────────────────────

const run = (cmd: string) => () => {
  const ctx = gctx;
  if (!ctx) return;
  const r = ctx.commands.run(cmd);
  if (typeof r === 'string' && r.startsWith('error')) ctx.events.emit('toast', { text: r.slice(7), ms: 2600 });
};
registerGodItem({ id: 'crystals.prism', tab: 'world', section: 'Crystal fields', label: 'Prism Valley (crystal colossi)', icon: '💎', feature: NAME, kind: 'button', onPress: run('prism go'), command: 'prism go' });
registerGodItem({ id: 'crystals.resonate', tab: 'world', section: 'Crystal fields', label: 'Resonate (shatter the nearest colossus)', icon: '🔔', feature: NAME, kind: 'button', onPress: run('resonate'), command: 'resonate' });
registerGodItem({ id: 'crystals.archroad', tab: 'world', section: 'Crystal fields', label: 'Drive the singing arches', icon: '🌈', feature: NAME, kind: 'button', onPress: run('archroad'), command: 'archroad' });
registerGodItem({ id: 'crystals.rod', tab: 'world', section: 'Crystal fields', label: 'Lightning rod (shard nova)', icon: '⚡', feature: NAME, kind: 'button', onPress: run('crystals rod'), command: 'crystals rod' });
registerGodItem({ id: 'crystals.bridge', tab: 'world', section: 'Crystal fields', label: 'Singing crystal bridge', icon: '🌉', feature: NAME, kind: 'button', onPress: run('crystalbridge go'), command: 'crystalbridge go' });
registerGodItem({ id: 'crystals.bridgeCollapse', tab: 'world', section: 'Crystal fields', label: 'Collapse the crystal bridge', icon: '💥', feature: NAME, kind: 'button', onPress: run('crystalbridge collapse'), command: 'crystalbridge collapse' });
registerGodItem({ id: 'crystals.mine', tab: 'world', section: 'Crystal fields', label: 'Crystal mine (ore carts)', icon: '⛏️', feature: NAME, kind: 'button', onPress: run('crystalmine go'), command: 'crystalmine go' });
registerGodItem({ id: 'crystals.cavein', tab: 'world', section: 'Crystal fields', label: 'Mine cave-in', icon: '🪨', feature: NAME, kind: 'button', onPress: run('crystalmine cavein'), command: 'crystalmine cavein' });
registerGodItem({ id: 'crystals.observatory', tab: 'world', section: 'Crystal fields', label: 'Crystal observatory', icon: '🔭', feature: NAME, kind: 'button', onPress: run('observatory go'), command: 'observatory go' });
registerGodItem({ id: 'crystals.lensfire', tab: 'world', section: 'Crystal fields', label: 'Fire the crystal lens', icon: '✴️', feature: NAME, kind: 'button', onPress: run('observatory fire'), command: 'observatory fire' });
registerGodItem({ id: 'crystals.rain', tab: 'world', section: 'Crystal fields', label: 'Shard rain on me', icon: '✨', feature: NAME, kind: 'button', onPress: run('crystals rain'), command: 'crystals rain' });

registerCodex({
  id: 'B13',
  title: 'Crystal fields',
  pitch: 'Colossal crystals that ring, glow and shatter in chain reactions.',
  category: 'Biomes',
  feature: NAME,
  controls: {
    pc: 'No new keys. Tab → Teleport → Biomes → Crystal fields, or Places → Prism Valley / Singing Bridge / Crystal Mine / Crystal Observatory / Arch Road. Near an observatory: the 🔭 context button fires its crystal lens. Tab → World → Crystal fields (resonate, singing arches, singing bridge + collapse, crystal mine + cave-in, observatory + lens, lightning rod, shard rain). Fire a rocket at the foot of a colossus, or at the arch under a crystal bridge.',
    pad: 'GOD → Teleport → Places → Prism Valley / Singing Bridge / Crystal Mine / Crystal Observatory. GOD → World → Crystal fields. Near an observatory: the context button fires its crystal lens.',
    phone: '☰ GOD → Teleport → Places → Prism Valley / Singing Bridge / Crystal Mine / Crystal Observatory. ☰ GOD → World → Crystal fields. Near an observatory: tap 🔭 to fire its crystal lens.',
  },
  tryIt: 'time 18:00; prism go; wait 2; resonate',
});

/** Kinds the module treats as crystal giants (read by other modules: W04 model keys). */
export const CRYSTAL_GIANT_KINDS = Object.keys(CRYSTAL_KINDS);
