/**
 * B14 · Violet forest (ring 2, uncanny): the live module of src/terrain/biomes/defs/b14-violet.ts.
 *  - LIGHT PAINTING (pollenTrail.ts): at night, anything crashing or flying through the violet woods leaves a ribbon of
 *    glowing pollen that hangs in the air for 30 s and drifts with the wind (the player body below 140 m, every tree
 *    that breaks, every blast within 1 km). One draw, animated in the vertex shader.
 *  - BLOOM PODS (pods.ts): lantern trees carry 7 luminous pods; shoot / hit / ram / blast one and it pops like a
 *    firework (sparks, neon flash, 6 m D01 blast) and sets off the lantern trees within 25 m: a crackling chain.
 *  - Places: Lantern Grove (the nearest grove: dense lantern trees) and Violet Lake (the nearest lake in the violet woods).
 * Commands: grove, pods, violet · Codex B14 · gca.json().features.violet.
 */
import * as THREE from 'three';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { warmMaterials } from '../../core/warm';
import type { TaskHandle } from '../../core/Tasks';
import type { GameContext } from '../../game/contracts';
import { registerFeature, type FeatureSystem } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerPlace, type PlaceDef } from '../../game/registry';
import { len2 } from '../../core/math';
import { CONFIG } from '../../config';
import { biomeIndexOf } from '../../terrain/biomes/registry';
import { sampleBiome } from '../../terrain/gen/field';
import { grovesNear, type GroveSite } from '../../terrain/gen/violet';
import { lakesNear, type WaterBody } from '../../terrain/gen/water';
import type { ScatterBreak } from '../../terrain/Scatter';
import { installVioletSites } from '../../terrain/gen/violetSitesSampler';
import type { ArchSite, DomeSite, GardenSite, LodgeSite, VioletSiteKind, VioletSiteRef, WalkwaySite } from '../../terrain/gen/violetSites';
import { CFG } from './config';
import { LANTERN, Pods } from './pods';
import { PollenTrail } from './pollenTrail';
import { disposeVioletMaterials, warmVioletMaterials } from './structures/kit';
import { VioletStreamer } from './structures/streamer';
import type { VStructure } from './structures/types';
import { Walkway, walkwayDriveIn, walkwayHubSpot } from './structures/walkway';
import { Lodge, lodgeApproach } from './structures/lodge';
import { Dome, domeView } from './structures/dome';
import { Arch, archView, Garden, gardenView } from './structures/landmarks';

const NAME = 'violet';
/** Scatter models of the violet forest (`${biomeKey}.${model}`): their breaks stir up glowing pollen. */
const MODELS = ['violet.tree', 'violet.veil', 'violet.lantern', 'violet.tuft'];

const _f = new THREE.Vector3();
const _a = new THREE.Vector3();

class Violet implements FeatureSystem {
  readonly name = NAME;
  readonly trail: PollenTrail;
  readonly pods: Pods;
  /** B14-b: walkways, lodges, domes, arches, pillar gardens (structures/*). */
  readonly structures: VioletStreamer;
  /** Player touch state (LOCAL last focus, speed m/s). */
  private touchLast = new THREE.Vector3();
  private touchHas = false;
  private rayO = new THREE.Vector3();
  private rayD = new THREE.Vector3();
  private readonly rayEach = (s: VStructure) => s.ray?.(this.rayO, this.rayD);
  private touchSpeed = 0;
  private touchMass = 0;
  private readonly touchEach = (s: VStructure) => s.touch?.(this.touchLast, this.touchSpeed, this.touchMass);
  private offs: (() => void)[] = [];
  private built = false;
  /** The violet forest is within 3 km of the camera (checked every second). */
  active = false;
  private activeT = 0;
  /** Trail state: last focus (LOCAL), distance carried over, gates (every 0.25 s). */
  private last = new THREE.Vector3();
  private hasLast = false;
  private acc = 0;
  private gateT = 0;
  private inViolet = false;
  private agl = 1e9;
  private touchT = 0;
  /** `pods` waiting for its grove to stream in (seconds left, delay once found). */
  pendingPods: { t: number; wait: number } | null = null;
  stats = { trailMotes: 0 };

  constructor(private ctx: GameContext) {
    this.trail = new PollenTrail(ctx);
    this.pods = new Pods(ctx, this.trail);
    this.structures = new VioletStreamer(ctx);
  }

  init(): void {
    const ctx = this.ctx;
    ctx.engine.scene.add(this.trail.mesh);
    installVioletSites();
    const St = this.structures;
    St.register('walkway', (ref) => new Walkway(ctx, ref.site as WalkwaySite, this.pods));
    St.register('lodge', (ref) => new Lodge(ctx, ref.site as LodgeSite, this.pods));
    St.register('dome', (ref) => new Dome(ctx, ref.site as DomeSite, this.pods, this.trail));
    St.register('arch', (ref) => new Arch(ctx, ref.site as ArchSite));
    St.register('garden', (ref) => new Garden(ctx, ref.site as GardenSite, this.pods));
    const T = ctx.terrain;
    for (const m of MODELS) T?.scatterIntercept?.(m, (b) => this.onBreak(b));
    const ev = ctx.events;
    this.offs.push(
      ev.on('originShift', ({ delta }) => {
        this.pods.originShift(delta.x, delta.z);
        this.last.x -= delta.x;
        this.last.z -= delta.z;
        this.touchLast.x -= delta.x;
        this.touchLast.z -= delta.z;
        this.structures.shift(delta.x, delta.z);
      }),
      ev.on('damage.restored', (e) => {
        if (e.near) return; // a partial restore (one chain site) is not ours
        this.pods.clear();
        this.trail.clear();
        this.structures.restore();
      }),
      ev.on('damage.hit', ({ input }) => {
        if (!this.active || input.source === 'violet.pod') return;
        const k = input.kind;
        if (k === 'fire' || k === 'shake' || k === 'flood') return;
        const p = input.position;
        if (p.distanceToSquared(ctx.engine.camera.position) > CFG.trail.blastR * CFG.trail.blastR) return;
        this.pods.blastAt(p, Math.max(1.5, (input.radius ?? 0) + 0.5));
        // light painting: blasts in the violet woods stir up glowing pollen
        const r = input.radius ?? 0;
        if (r >= 3 && this.violetAt(p.x, p.z) > 0.35) this.trail.burst(p.x, p.y + 1.5, p.z, Math.min(60, r * CFG.trail.burstBlast), Math.min(30, r), 4);
      }),
      ev.on('weaponFired', (e) => {
        if (this.active) this.pods.ray(e.position, e.dir);
        if (this.structures.live.size) {
          this.rayO.copy(e.position);
          this.rayD.copy(e.dir);
          this.structures.forEachBuilt(this.rayEach);
        }
      }),
    );
    this.built = true;
  }

  warmup(): void {
    warmMaterials(this.ctx, [this.trail.warmEntry()]);
    warmVioletMaterials(this.ctx);
  }

  /** A violet scatter thing breaks (blast, ram, plane, bolt): glowing pollen bursts from its crown; lanterns go off. */
  private onBreak(b: ScatterBreak): boolean {
    if (b.key === LANTERN) this.pods.treeBreaking(b.x, b.y, b.z, b.yaw, b.scale);
    const h = b.height * Math.abs(b.sy || b.scale);
    if (b.key === 'violet.tuft') this.trail.burst(b.x, b.y + 0.6, b.z, 3, 1, 1.5);
    else this.trail.burst(b.x, b.y + h * 0.62, b.z, CFG.trail.burstTree, Math.max(2, h * 0.28), 3);
    return false; // the scatter's own topple / pop goes on
  }

  /** Weight (0..1) of the violet forest at a LOCAL point (field, ~2 µs). */
  violetAt(x: number, z: number): number {
    const R = this.ctx.terrain?.regionAt?.(x, z);
    if (!R) return 0;
    return (R.key === NAME ? 1 - R.t - R.u : 0) + (R.keyB === NAME ? R.t : 0);
  }

  /** Where the player is (LOCAL): the controllable while playing, else the camera. */
  here(): THREE.Vector3 {
    const f = this.ctx.control?.active?.focus;
    return f ? _f.copy(f) : _f.copy(this.ctx.engine.camera.position);
  }

  update(dt: number): void {
    if (!this.built) return;
    const ctx = this.ctx;
    this.activeT -= dt;
    if (this.activeT <= 0) {
      this.activeT = 1;
      this.active = (ctx.terrain?.biomeWeightNear?.(NAME, 3000) ?? 0) > 0;
    }
    this.pods.update(dt);
    if (this.active && dt > 0) this.paint(dt);
    else this.hasLast = false;
    if (this.pendingPods) this.tryPendingPods(dt);
    this.trail.update(dt);
    this.structures.update(dt);
    if (this.structures.live.size && dt > 0) this.touchStructures(dt);
    else this.touchHas = false;
  }

  fixedUpdate(dt: number): void {
    if (this.built) this.structures.fixedUpdate(dt);
  }

  /** The player's weight on the rope bridges, pods brushed off in passing (every built structure). */
  private touchStructures(dt: number): void {
    const f = this.here();
    if (!this.touchHas) {
      this.touchLast.copy(f);
      this.touchHas = true;
      return;
    }
    const d = f.distanceTo(this.touchLast);
    this.touchSpeed = d > 250 ? 0 : d / dt;
    const mode = this.ctx.control?.active?.mode ?? this.ctx.game.mode;
    this.touchMass = mode === 'car' ? CFG.structures.carMass : mode === 'foot' ? CFG.structures.footMass : 0;
    this.touchLast.copy(f);
    this.structures.forEachBuilt(this.touchEach);
  }

  /** The player body paints the night air; it also brushes pods off the lantern trees. */
  private paint(dt: number): void {
    const f = this.here();
    if (!this.hasLast) {
      this.last.copy(f);
      this.hasLast = true;
      this.acc = 0;
      return;
    }
    const dx = f.x - this.last.x;
    const dy = f.y - this.last.y;
    const dz = f.z - this.last.z;
    const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (d > 250) {
      // a teleport / respawn: start over from here
      this.last.copy(f);
      this.acc = 0;
      return;
    }
    const speed = d / dt;
    this.gateT -= dt;
    if (this.gateT <= 0) {
      this.gateT = 0.25;
      this.inViolet = this.violetAt(f.x, f.z) > 0.35;
      let g = 0;
      try {
        g = this.ctx.world.groundHeightAt(f.x, f.z);
      } catch {
        g = 0;
      }
      this.agl = Number.isFinite(g) ? f.y - g : 1e9;
    }
    const T = CFG.trail;
    const night = GLOBAL_UNIFORMS.uNight.value;
    if (this.inViolet && this.agl < T.trailAgl && speed > T.trailSpeed && night > T.night - 0.1) {
      // probability ramps in around the night threshold; one mote every `step` m, spread over the body's wake
      const gate = Math.min(1, (night - (T.night - 0.1)) / 0.2);
      const step = Math.max(0.25, Math.min(2, speed / Math.max(10, T.trailRate)));
      const spread = 1.5 + Math.min(10, speed * 0.06);
      this.acc += d;
      let n = 0;
      while (this.acc >= step && n < 60) {
        this.acc -= step;
        n++;
        if (Math.random() > gate) continue;
        const t = d > 1e-6 ? 1 - this.acc / d : 1;
        const a = Math.random() * Math.PI * 2;
        const r = spread * Math.sqrt(Math.random());
        const k = 0.12 / Math.max(dt, 1e-3);
        this.trail.mote(
          this.last.x + dx * t + Math.cos(a) * r,
          this.last.y + dy * t + (Math.random() - 0.5) * spread * 0.7,
          this.last.z + dz * t + Math.sin(a) * r,
          dx * k + (Math.random() - 0.5) * 3,
          dy * k + (Math.random() - 0.3) * 2,
          dz * k + (Math.random() - 0.5) * 3,
          T.life,
          0,
        );
        this.stats.trailMotes++;
      }
      if (this.acc > step * 4) this.acc = 0;
    } else this.acc = 0;
    // flying / driving through the pods pops them
    this.touchT -= dt;
    if (this.touchT <= 0 && this.agl < 40 && speed > 2) {
      this.touchT = 0.1;
      this.pods.popNear(f, CFG.pods.touch + Math.min(4, speed * 0.04));
    }
    this.last.copy(f);
  }

  /** `pods` right after a teleport: wait for the grove's trees to stream in, then a beat, then the first pod. */
  private tryPendingPods(dt: number): void {
    const P = this.pendingPods;
    if (!P) return;
    P.t -= dt;
    if (P.t <= 0) {
      this.pendingPods = null;
      return;
    }
    const f = this.here();
    const T = this.ctx.terrain;
    if (!T?.scatterNear || !T.scatterNear(LANTERN, f, 250, NEAR1, 1)) return;
    P.wait -= dt;
    if (P.wait > 0) return;
    if (this.popNearest(f) > 0) this.pendingPods = null;
  }

  /** Start a chain at the pod nearest to a LOCAL point (60 m, then 250 m). */
  popNearest(p: THREE.Vector3): number {
    return this.pods.popNear(p, 60) || this.pods.popNear(p, 250);
  }

  dispose(): void {
    for (const f of this.offs) f();
    this.offs.length = 0;
    for (const m of MODELS) this.ctx.terrain?.scatterIntercept?.(m, null);
    this.structures.dispose();
    this.ctx.tasks.cancel('violet.places');
    structJob = null;
    this.trail.dispose();
    this.pods.clear();
    disposeVioletMaterials();
    this.built = false;
  }
}
const NEAR1: number[] = [];

let sys: Violet | null = null;
registerFeature({ name: NAME, ids: ['B14'], slot: 'postVehicle', create: (ctx) => (sys = new Violet(ctx)) });

// ─────────────────────────────── helpers: the nearest grove / lake in the violet woods ───────────────────────────────

const compass = (dx: number, dz: number) => ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'][Math.round(((Math.atan2(dx, -dz) * 180) / Math.PI + 360) / 45) % 8];
const km = (m: number) => (m >= 1000 ? `${(m / 1000).toFixed(1)} km` : `${Math.round(m)} m`);
const headingOf = (dx: number, dz: number) => Math.round(((Math.atan2(dx, -dz) * 180) / Math.PI + 360) % 360);

/** The player's ABSOLUTE x/z. */
function playerAbs(ctx: GameContext): { x: number; z: number } {
  const p = sys ? sys.here() : ctx.engine.camera.position;
  return { x: p.x + ctx.origin.offset.x, z: p.z + ctx.origin.offset.z };
}

interface Sites {
  x: number;
  z: number;
  t: number;
  grove: GroveSite | null;
  lake: WaterBody | null;
  /** The search started at the nearest violet site (the player is far from the forest). */
  far: boolean;
}
let sitesCache: Sites | null = null;

/** Is the violet forest dominant at an ABSOLUTE point? */
function violetDominant(ax: number, az: number): boolean {
  const vi = biomeIndexOf(NAME);
  return vi >= 0 && sampleBiome(ax, az, CONFIG.game.seed).a === vi;
}

/** The nearest Lantern Grove and Violet Lake (searched around the player, or around the nearest violet site). */
function sites(ctx: GameContext): Sites | null {
  const p = playerAbs(ctx);
  const now = performance.now();
  const c = sitesCache;
  if (c && len2(c.x - p.x, c.z - p.z) < 3000 && now - c.t < 120000) return c;
  const T = ctx.terrain;
  let ox = p.x;
  let oz = p.z;
  let far = false;
  if (!violetDominant(p.x, p.z) && (T?.biomeWeightNear?.(NAME, 6000) ?? 0) <= 0) {
    const s = T?.findBiome?.(NAME, p.x, p.z);
    if (!s) return null;
    ox = s.ax;
    oz = s.az;
    far = true;
  }
  const seed = CONFIG.game.seed;
  const grove = grovesNear(ox, oz, 9000, seed).find((g) => violetDominant(g.x, g.z)) ?? null;
  let lake: WaterBody | null = null;
  try {
    lake = lakesNear(ox, oz, 12000, seed).find((l) => violetDominant(l.x, l.z)) ?? null;
  } catch {
    lake = null;
  }
  sitesCache = { x: p.x, z: p.z, t: now, grove, lake, far };
  return sitesCache;
}

/** The grove's arrival point: its edge on the player's side, facing the heart. */
function groveArrival(g: GroveSite, from: { x: number; z: number }): { x: number; z: number; heading: number } {
  let dx = from.x - g.x;
  let dz = from.z - g.z;
  const l = len2(dx, dz);
  if (l < 1) {
    dx = 0;
    dz = 1;
  } else {
    dx /= l;
    dz /= l;
  }
  const r = g.r * 0.85 + 25;
  return { x: g.x + dx * r, z: g.z + dz * r, heading: headingOf(-dx, -dz) };
}

// ─────────────────────────────── commands ───────────────────────────────

registerAgentCommand(
  'grove',
  (args, _raw, ctx) => {
    const S = sites(ctx);
    const g = S?.grove;
    if (!S || !g) return 'error: no lantern grove found (the violet forest is ring 2, ~120 km north-east: biome go violet first)';
    const p = playerAbs(ctx);
    const d = len2(g.x - p.x, g.z - p.z);
    if (args[0] === 'go' || args[0] === 'tp' || args[0] === 'view') {
      const a = groveArrival(g, S.far ? { x: g.x + 1, z: g.z + 400 } : p);
      const res = ctx.commands.exec(`teleport at ${Math.round(a.x)} ${Math.round(a.z)} agl 2 heading ${a.heading}`);
      if (res.startsWith('error')) return res;
      sitesCache = null;
      return `🏮 Lantern Grove ${g.key}: you stand at its edge facing the heart (${Math.round(2 * g.r)} m across, lantern trees hung with glowing pods) · pods = start a chain · time 22:00 for the glow`;
    }
    return `🏮 nearest Lantern Grove ${g.key}: ${km(d)} ${compass(g.x - p.x, g.z - p.z)} · ${Math.round(2 * g.r)} m across · at ${Math.round(g.x)} ${Math.round(g.z)} (grove go)`;
  },
  'grove [go] · the nearest Lantern Grove of the violet forest (dense lantern trees hung with luminous pods): distance, bearing, size, absolute x z · go = stand at its edge facing the heart (pods then starts a chain; time 22:00 for the night glow)',
  { feature: NAME },
);

registerAgentCommand(
  'pods',
  (_args, _raw, ctx) => {
    const S = sys;
    if (!S) return 'error: the violet module is not running';
    const f = S.here();
    const n = S.popNearest(f);
    if (n > 0) return `🎆 a pod pops: ${n} pods of that tree crackle off, the lantern trees within ${CFG.pods.neighbour} m follow (≤ ${CFG.pods.maxChain} pods per chain)`;
    if (!(ctx.terrain?.biomeWeightNear?.(NAME, 3000) ?? 0)) return 'error: no lantern trees around you (grove go first: the violet forest, ring 2)';
    S.pendingPods = { t: 12, wait: 1.2 };
    return '🎆 the grove is still growing in: the nearest pod goes off in a moment';
  },
  'pods · pops the bloom pod nearest to you (lantern trees of the violet forest): a pink-gold firework with a small 6 m blast; its tree\'s other pods crackle after it and every lantern tree within 25 m follows after 0.15–0.4 s, a chain through the canopy (≤ 60 pods). Right after grove go it waits for the trees to stream in. Shooting, ramming, blasting or flying through a pod does the same',
  { feature: NAME },
);

registerAgentCommand(
  'violet',
  (_args, _raw, ctx) => {
    const S = sys;
    if (!S) return 'error: the violet module is not running';
    const w = ctx.terrain?.biomeWeightNear?.(NAME, 3000) ?? 0;
    const p = playerAbs(ctx);
    const st = sites(ctx);
    const night = GLOBAL_UNIFORMS.uNight.value;
    const P = S.pods.stats;
    const L = S.trail.stats;
    return [
      `🌌 violet forest weight around you ${w.toFixed(2)}${w > 0 ? '' : ' (biome go violet)'} · night ${night.toFixed(2)}${night < CFG.trail.night ? ' (the light painting needs night: time 23:00)' : ''}`,
      `nearest Lantern Grove ${st?.grove ? `${km(len2(st.grove.x - p.x, st.grove.z - p.z))} ${compass(st.grove.x - p.x, st.grove.z - p.z)}` : 'none found'} · Violet Lake ${st?.lake ? `${st.lake.name} ${km(len2(st.lake.x - p.x, st.lake.z - p.z))} ${compass(st.lake.x - p.x, st.lake.z - p.z)}` : 'none found'}`,
      `pods popped ${P.pops} · chains ${P.chains} (longest ${P.longest}) · trees spent ${P.spent} · queued ${S.pods.queued}`,
      `light painting: ${L.motes} motes · ${L.sparks} sparks · ${L.bursts} bursts · trail ${S.stats.trailMotes}`,
      'commands: grove [go] · pods · biome go violet · time 23:00',
    ].join('\n');
  },
  'violet · the B14 status: violet forest weight around you, night level, the nearest Lantern Grove and Violet Lake, pods popped / chains / spent trees, light-painting motes / sparks / bursts',
  { feature: NAME },
);

// ─────────────────────────────── B14-b · structures: walkway, lodge, dome, arch, pillar garden ───────────────────────────────

const STRUCT_NAMES: Record<VioletSiteKind, string> = { walkway: 'Lantern Walk', lodge: 'Glass Lodge', dome: 'Pollen Dome', arch: 'Lavender Arch', garden: 'Pillar Garden' };
const STRUCT_ICONS: Record<VioletSiteKind, string> = { walkway: '🌉', lodge: '🏡', dome: '🔮', arch: '🌈', garden: '🗿' };

/** The nearest site of a kind: around the player (in / near the violet woods) or around the nearest violet site. */
function nearestStructure(ctx: GameContext, kind: VioletSiteKind): { ref: VioletSiteRef; far: boolean } | null {
  if (!sys) return null;
  const p = playerAbs(ctx);
  let ox = p.x;
  let oz = p.z;
  let far = false;
  if (!violetDominant(p.x, p.z) && (ctx.terrain?.biomeWeightNear?.(NAME, 6000) ?? 0) <= 0) {
    const s = ctx.terrain?.findBiome?.(NAME, p.x, p.z);
    if (!s) return null;
    ox = s.ax;
    oz = s.az;
    far = true;
  }
  for (const r of [5000, 11000, 20000]) {
    const ref = sys.structures.nearestSite(kind, ox, oz, r);
    if (ref) return { ref, far };
  }
  return null;
}

/** The built structure of a site (after `expect` it builds during the teleport fade). */
function builtOf<T extends VStructure>(ref: VioletSiteRef): T | null {
  return (sys?.structures.get(ref.key) as T | null) ?? null;
}

function structureLine(ctx: GameContext, kind: VioletSiteKind): string {
  const n = nearestStructure(ctx, kind);
  if (!n) return `${STRUCT_ICONS[kind]} no ${STRUCT_NAMES[kind]} found (the violet forest is ring 2, ~120 km north-east: biome go violet first)`;
  const p = playerAbs(ctx);
  const d = len2(n.ref.x - p.x, n.ref.z - p.z);
  const b = builtOf(n.ref);
  return `${STRUCT_ICONS[kind]} nearest ${STRUCT_NAMES[kind]} ${n.ref.key}: ${km(d)} ${compass(n.ref.x - p.x, n.ref.z - p.z)} · at ${Math.round(n.ref.x)} ${Math.round(n.ref.z)}${b ? ` · ${b.info()}` : ' · (builds within view)'}`;
}

registerAgentCommand(
  'walkway',
  (args, _raw, ctx) => {
    const S = sys;
    if (!S) return 'error: the violet module is not running';
    const sub = args[0] ?? '';
    if (sub === '' || sub === 'info') return structureLine(ctx, 'walkway');
    const n = nearestStructure(ctx, 'walkway');
    if (!n) return 'error: no Lantern Walk found (biome go violet first)';
    const site = n.ref.site as WalkwaySite;
    if (sub === 'go' || sub === 'drive') {
      const a = walkwayDriveIn(site);
      S.structures.expect(n.ref);
      if (!a) return ctx.commands.exec(`teleport at ${Math.round(site.x + 70)} ${Math.round(site.z + 70)} agl 30 heading 315`);
      if (ctx.control?.active?.mode !== 'car') ctx.commands.exec('become car');
      const res = ctx.commands.exec(`teleport at ${a.x.toFixed(1)} ${a.z.toFixed(1)} agl 0.6 heading ${Math.round(a.heading)}`);
      if (res.startsWith('error')) return res;
      return `🌉 Lantern Walk ${site.key}: your car faces the spiral ramp up the first tree (deck ~15 m up) · gas: up the ramp, then across the rope bridges (they sag under the car) · walkway cut = snap the bridge you are nearest to`;
    }
    if (sub === 'walk' || sub === 'foot') {
      const a = walkwayHubSpot(site);
      S.structures.expect(n.ref);
      if (ctx.control?.active?.mode !== 'foot') ctx.commands.exec('become foot');
      const res = ctx.commands.exec(`teleport at ${a.x.toFixed(1)} ${a.z.toFixed(1)} agl ${a.agl.toFixed(1)} heading 0`);
      if (res.startsWith('error')) return res;
      return `🌉 Lantern Walk ${site.key}: on foot on the hub deck, 22 m up in the lantern canopy · walk the rope bridges (they bob under every step), climb to the crow's nest · time 22:00 for the glow`;
    }
    const w = builtOf<Walkway>(n.ref);
    if (!w) return 'error: the Lantern Walk is not built yet (walkway go first, then wait a second)';
    if (sub === 'cut') {
      const side = args[1] === 'left' || args[1] === 'right' ? args[1] : 'both';
      const r = w.cutNearest(S.here(), side);
      return r ? `✂️ the rope bridge nearest to you snaps (${side === 'both' ? 'both ropes' : `${side} rope`}, ${r}): it swings down against the trunks` : 'error: every bridge is already down (Tab → World → Restore destruction)';
    }
    if (sub === 'pods') {
      const f = S.here();
      const i = w.popPodNear(f);
      return i ? '🎆 the walkway lanterns go off: each pod sets off its neighbours and the lantern trees around' : 'error: no lantern pod left on the walkway';
    }
    if (sub === 'fell' || sub === 'topple') {
      const n = args[1] !== undefined ? Number(args[1]) : -1;
      const i = w.fellTree(Number.isFinite(n) ? n : -1);
      return i >= 0 ? `🌲 walkway tree ${i} falls away from the hub: its deck and crown come down with it and every rope bridge tied to it lets go of that end` : 'error: no standing walkway tree to fell (or the collapse system is off; Tab → World → Restore destruction)';
    }
    return 'error: walkway [go|walk|cut [left|right]|pods|fell [i]]';
  },
  'walkway [go|walk|cut [left|right]|pods|fell [i]] · the tree-top Lantern Walk of the violet forest (a hub lantern tree + ring trees with decks 11–24 m up, verlet rope bridges, a spiral ramp): distance / state · go = car at the foot of the spiral ramp (drive up and across the bridges: they sag under the car) · walk = on foot on the hub deck · cut = snap the nearest bridge (left / right = one rope: the deck flips and hangs) · pods = set off the walkway lanterns · fell = topple a ring tree (or tree i, 0 = the hub) away from the hub: its bridges let go of it and swing down',
  { feature: NAME },
);

registerAgentCommand(
  'lodge',
  (args, _raw, ctx) => {
    const S = sys;
    if (!S) return 'error: the violet module is not running';
    const sub = args[0] ?? '';
    if (sub === '' || sub === 'info') return structureLine(ctx, 'lodge');
    const n = nearestStructure(ctx, 'lodge');
    if (!n) return 'error: no Glass Lodge found (biome go violet first)';
    const site = n.ref.site as LodgeSite;
    if (sub === 'go' || sub === 'drive') {
      const a = lodgeApproach(site);
      S.structures.expect(n.ref);
      if (ctx.control?.active?.mode !== 'car') ctx.commands.exec('become car');
      const res = ctx.commands.exec(`teleport at ${a.x.toFixed(1)} ${a.z.toFixed(1)} agl ${a.agl} heading ${Math.round(a.heading)}`);
      if (res.startsWith('error')) return res;
      return `🏡 Glass Lodge ${site.key}: your car faces its back ramp 45 m ahead · gas straight on: up the ramp, through the glass, across the living room, out the lake-side glass, over the deck and into the violet lake (turbo for the splash)`;
    }
    const L = builtOf<Lodge>(n.ref);
    if (!L) return 'error: the Glass Lodge is not built yet (lodge go first, then wait a second)';
    if (sub === 'shatter' || sub === 'glass') return `💥 ${L.shatterAll()} glass panes burst outward, the deck lamps pop`;
    if (sub === 'collapse' || sub === 'fall') return L.collapse() ? '🏚️ the ground floor gives way: the upper storey and the roof drop onto it' : 'error: it is already down (or the collapse system is off)';
    return 'error: lodge [go|shatter|collapse]';
  },
  'lodge [go|shatter|collapse] · the Glass Lodge on a violet lake (two storeys of glass on a stone plinth, deck and jetty over the water, warm-lit at night): distance / state · go = car 45 m behind its back ramp, facing it (drive through the living room and into the lake) · shatter = every pane bursts · collapse = the ground floor gives way (the upper storey drops)',
  { feature: NAME },
);

registerAgentCommand(
  'dome',
  (args, _raw, ctx) => {
    const S = sys;
    if (!S) return 'error: the violet module is not running';
    const sub = args[0] ?? '';
    if (sub === '' || sub === 'info') return structureLine(ctx, 'dome');
    const n = nearestStructure(ctx, 'dome');
    if (!n) return 'error: no Pollen Dome found (biome go violet first)';
    const site = n.ref.site as DomeSite;
    if (sub === 'go' || sub === 'view') {
      const a = domeView(site);
      S.structures.expect(n.ref);
      const res = ctx.commands.exec(`teleport at ${a.x.toFixed(1)} ${a.z.toFixed(1)} agl ${a.agl} heading ${Math.round(a.heading)}`);
      if (res.startsWith('error')) return res;
      return `🔮 Pollen Dome ${site.key}: ${Math.round(site.r)} m glass dome ahead (the airlock faces you) · shoot out 8 sectors, hit the glowing core or crash into it and it breaches: a golden pollen storm · dome breach does it now`;
    }
    const D = builtOf<Dome>(n.ref);
    if (!D) return 'error: the Pollen Dome is not built yet (dome go first, then wait a second)';
    if (sub === 'breach' || sub === 'burst') return D.breachNow() ? '🌟 the dome breaches: the core blows in a gold-neon blast, every panel bursts outward and a golden pollen storm erupts over the forest (best at night)' : 'error: it is already breached (Tab → World → Restore destruction)';
    return 'error: dome [go|breach]';
  },
  'dome [go|breach] · the Pollen Research Dome of the violet forest (a 24–32 m geodesic glass dome with a glowing 13 m specimen bloom, sample tanks, a radio mast, pollen collectors): distance / state · go = 12 m up in front of its airlock · breach = the core blows, every panel bursts and a golden pollen storm hangs over the woods for half a minute (also: shoot out 8 glass sectors, hit the core, crash into it)',
  { feature: NAME },
);

// W06 owns `arch` (stone arches over the desert canyons) and forwards to `lavender` inside the violet forest
registerAgentCommand(
  'lavender',
  (args, _raw, ctx) => {
    const S = sys;
    if (!S) return 'error: the violet module is not running';
    const sub = args[0] ?? '';
    if (sub === '' || sub === 'info') return structureLine(ctx, 'arch');
    const n = nearestStructure(ctx, 'arch');
    if (!n) return 'error: no Lavender Arch found (biome go violet first)';
    const site = n.ref.site as ArchSite;
    if (sub === 'go' || sub === 'fly' || sub === 'view') {
      const air = sub === 'fly';
      const a = archView(site, air);
      S.structures.expect(n.ref);
      if (air && ctx.control?.active?.mode !== 'plane') ctx.commands.exec('become viper');
      const res = ctx.commands.exec(`teleport at ${a.x.toFixed(1)} ${a.z.toFixed(1)} agl ${a.agl} heading ${Math.round(a.heading)}${air ? ' speed 110' : ''}`);
      if (res.startsWith('error')) return res;
      return air
        ? `🌈 Lavender Arch ${site.key}: a Viper 1.4 km out, level with the middle of the ${Math.round(site.height)} m arch, flying at it: thread the opening (${Math.round(site.span)} m span)`
        : `🌈 Lavender Arch ${site.key}: ${Math.round(site.span)} m span, ${Math.round(site.height)} m tall, 420 m ahead · arch fly = thread it in a jet · arch collapse = break the keystone`;
    }
    const A = builtOf<Arch>(n.ref);
    if (!A) return 'error: the Lavender Arch is not built yet (arch go first, then wait a second)';
    if (sub === 'collapse' || sub === 'fall' || sub === 'break') return A.collapse() ? '💥 the keystone breaks: both shoulders crash down in stages (dust walls, the woods flattened), the legs stay standing as two horns' : 'error: the keystone is already down (Tab → World → Restore destruction)';
    return 'error: lavender [go|fly|collapse] (or arch … in the violet forest)';
  },
  'lavender [go|fly|collapse] · (`arch …` in the violet forest) the Lavender Arch, a natural arch of banded lavender stone (170–260 m span, 95–245 m tall, glowing crystal veins and veils at night): distance / state · go = on the ground 420 m in front of the opening · fly = a Viper 1.4 km out level with the opening, flying at it · collapse = break the keystone (staged D03 fall; a broken leg brings its half down too)',
  { feature: NAME, aliases: ['lavenderarch'] },
);

registerAgentCommand(
  'pillars',
  (args, _raw, ctx) => {
    const S = sys;
    if (!S) return 'error: the violet module is not running';
    const sub = args[0] ?? '';
    if (sub === '' || sub === 'info') return structureLine(ctx, 'garden');
    const n = nearestStructure(ctx, 'garden');
    if (!n) return 'error: no Pillar Garden found (biome go violet first)';
    const site = n.ref.site as GardenSite;
    if (sub === 'go' || sub === 'view') {
      const a = gardenView(site);
      S.structures.expect(n.ref);
      const res = ctx.commands.exec(`teleport at ${a.x.toFixed(1)} ${a.z.toFixed(1)} agl ${a.agl} heading ${a.heading}`);
      if (res.startsWith('error')) return res;
      return `🗿 Pillar Garden ${site.key}: ${site.pillars.length} lavender stone pillars ahead (28–85 m, crowned with hanging gardens and cyan crystals) · pillars topple = fell the outermost one into the others`;
    }
    const Gd = builtOf<Garden>(n.ref);
    if (!Gd) return 'error: the Pillar Garden is not built yet (pillars go first, then wait a second)';
    if (sub === 'topple' || sub === 'domino' || sub === 'dominoes') {
      const i = Gd.topple();
      return i >= 0 ? `🗿 pillar ${i} falls toward the heart of the garden: where it lands the next one goes (dominoes)` : 'error: every pillar is already down (Tab → World → Restore destruction)';
    }
    return 'error: pillars [go|topple]';
  },
  'pillars [go|topple] · the Pillar Garden of the violet forest (16–24 lavender stone pillars 28–85 m tall in a 150–200 m grove, crowned with glowing hanging gardens or cyan crystals): distance / state · go = 35 m up at its edge, facing its heart · topple = fell the outermost pillar toward the heart: each one knocks over the next where it lands (D03 dominoes)',
  { feature: NAME },
);

registerAgentState(NAME, (ctx) => ({
  active: sys?.active ?? false,
  night: +GLOBAL_UNIFORMS.uNight.value.toFixed(2),
  pods: sys?.pods.stats.pops ?? 0,
  chains: sys?.pods.stats.chains ?? 0,
  longestChain: sys?.pods.stats.longest ?? 0,
  spent: sys?.pods.stats.spent ?? 0,
  queued: sys?.pods.queued ?? 0,
  motes: sys?.trail.stats.motes ?? 0,
  sparks: sys?.trail.stats.sparks ?? 0,
  trail: sys?.stats.trailMotes ?? 0,
  weight: +(ctx.terrain?.biomeWeightNear?.(NAME, 3000) ?? 0).toFixed(2),
  // B14-b: the structures standing around you (keys: walkway.<cell>, lodge.<cell>, dome.<cell>, arch.<cell>, garden.<cell>)
  structures: sys ? { live: sys.structures.stats.live, built: sys.structures.stats.built, keys: Array.from(sys.structures.live.keys()) } : null,
}));

// ─────────────────────────────── Teleport → places ───────────────────────────────

registerPlace(
  Object.assign(
    (ctx: GameContext): PlaceDef[] => {
      if (!sys || !ctx.origin) return [];
      const S = sites(ctx);
      if (!S) return [];
      const out: PlaceDef[] = [];
      const p = playerAbs(ctx);
      if (S.grove) {
        const a = groveArrival(S.grove, S.far ? { x: S.grove.x + 1, z: S.grove.z + 400 } : p);
        out.push({ id: 'violet.grove', name: 'Lantern Grove', icon: '🏮', category: 'biome', feature: NAME, ax: a.x, az: a.z, ring: 2, blurb: 'lantern trees hung with glowing pods (pods = a firework chain; best at night)', arrive: { agl: 2, heading: a.heading } });
      }
      if (S.lake) {
        const L = S.lake;
        const r = Math.max(120, L.size * 0.5 + 60);
        _a.set(p.x - L.x, 0, p.z - L.z);
        if (_a.lengthSq() < 1) _a.set(0, 0, 1);
        _a.normalize();
        out.push({ id: 'violet.lake', name: 'Violet Lake', icon: '💜', category: 'biome', feature: NAME, ax: L.x + _a.x * r, az: L.z + _a.z * r, ring: 2, blurb: `${L.name}: violet water under the purple woods`, arrive: { agl: 30, heading: headingOf(-_a.x, -_a.z) } });
      }
      return out;
    },
    { feature: NAME },
  ),
);

// B14-b places: the nearest walkway / lodge / dome / arch / garden (searched only in or near the violet woods: the
// Teleport menu stays cheap anywhere; far away it lists what was found last time)
let structCache: { x: number; z: number; t: number; refs: { kind: VioletSiteKind; ref: VioletSiteRef }[] } | null = null;
/**
 * Z09-i: a cold search (5 kinds, 9–16 km, terrain probes per cell) cost ONE 2.2 s call right after a teleport into the
 * woods. It now runs as a ctx.tasks job (owner 'violet.places': one kind at a time, ≤ ~1.5 ms per slice, memoized
 * cells are free); the Teleport menu lists what was found last time until it finishes.
 */
let structJob: TaskHandle | null = null;
function startStructSearch(ctx: GameContext, x: number, z: number): void {
  if (!sys) return;
  const S = sys.structures;
  const kinds: VioletSiteKind[] = ['walkway', 'lodge', 'dome', 'arch', 'garden'];
  const refs: { kind: VioletSiteKind; ref: VioletSiteRef }[] = [];
  let k = 0;
  let gen: Generator<void, VioletSiteRef | null, void> | null = null;
  const finish = (): true => {
    structCache = { x, z, t: performance.now(), refs };
    structJob = null;
    return true;
  };
  structJob = ctx.tasks.enqueue('violet.places', () => {
    const t0 = performance.now();
    while (k < kinds.length) {
      if (!gen) gen = S.searchSite(kinds[k], x, z, kinds[k] === 'arch' ? 16000 : 9000);
      const st = gen.next();
      if (st.done) {
        if (st.value) refs.push({ kind: kinds[k], ref: st.value });
        gen = null;
        k++;
      }
      if (performance.now() - t0 > 1.5) return k >= kinds.length ? finish() : false;
    }
    return finish();
  });
}
registerPlace(
  Object.assign(
    (ctx: GameContext): PlaceDef[] => {
      if (!sys || !ctx.origin) return [];
      const p = playerAbs(ctx);
      const now = performance.now();
      const c = structCache;
      const near = (ctx.terrain?.biomeWeightNear?.(NAME, 6000) ?? 0) > 0;
      if (near && (!structJob || structJob.done || structJob.cancelled) && (!c || len2(c.x - p.x, c.z - p.z) > 3000 || now - c.t > 120000)) startStructSearch(ctx, p.x, p.z);
      const out: PlaceDef[] = [];
      for (const { kind, ref } of structCache?.refs ?? []) {
        if (kind === 'walkway') {
          const a = walkwayDriveIn(ref.site as WalkwaySite);
          if (a) out.push({ id: 'violet.walkway', name: 'Lantern Walk', icon: '🌉', category: 'site', feature: NAME, ax: a.x, az: a.z, ring: 2, blurb: 'tree-top walkway: drive up the spiral ramp and across the rope bridges (walkway cut snaps one)', arrive: { agl: 0.6, heading: Math.round(a.heading) } });
        } else if (kind === 'lodge') {
          const a = lodgeApproach(ref.site as LodgeSite);
          out.push({ id: 'violet.lodge', name: 'Glass Lodge', icon: '🏡', category: 'site', feature: NAME, ax: a.x, az: a.z, ring: 2, blurb: 'a glass-walled lodge on a violet lake: drive straight through it and into the water', arrive: { agl: a.agl, heading: Math.round(a.heading) } });
        } else if (kind === 'dome') {
          const a = domeView(ref.site as DomeSite);
          out.push({ id: 'violet.dome', name: 'Pollen Dome', icon: '🔮', category: 'site', feature: NAME, ax: a.x, az: a.z, ring: 2, blurb: 'a glass research dome with a glowing specimen: breach it for a golden pollen storm', arrive: { agl: a.agl, heading: Math.round(a.heading) } });
        } else if (kind === 'arch') {
          const a = archView(ref.site as ArchSite, false);
          out.push({ id: 'violet.arch', name: 'Lavender Arch', icon: '🌈', category: 'site', feature: NAME, ax: a.x, az: a.z, ring: 2, blurb: 'a natural stone arch 100–250 m tall: fly under it, or bring it down', arrive: { agl: a.agl, heading: Math.round(a.heading) } });
        } else if (kind === 'garden') {
          const a = gardenView(ref.site as GardenSite);
          out.push({ id: 'violet.pillars', name: 'Pillar Garden', icon: '🗿', category: 'site', feature: NAME, ax: a.x, az: a.z, ring: 2, blurb: 'a grove of lavender stone pillars with hanging gardens: slalom through, or topple them like dominoes', arrive: { agl: a.agl, heading: a.heading } });
        }
      }
      return out;
    },
    { feature: NAME },
  ),
);

registerCodex({
  id: 'B14-b',
  title: 'Violet forest structures',
  pitch: 'Rope bridges in the lantern canopy, a glass lodge to drive through, a dome of golden pollen, a stone arch and pillar dominoes.',
  category: 'Biomes',
  feature: NAME,
  controls: {
    pc: 'No new keys: Tab → Teleport → Places → Lantern Walk puts your car at the foot of a spiral ramp winding up a lantern tree; drive up and across the sagging rope bridges (or walk them on foot). Shoot a rope (left mouse / J) and that side lets go; blast a bridge and its halves swing down. Places → Glass Lodge: floor it through the glass house and into the lake. Places → Pollen Dome: shoot out its glass or hit its glowing core and it breaches in a golden pollen storm. Places → Lavender Arch: fly under it, then bring the keystone down. Places → Pillar Garden: hit one pillar and they fall like dominoes.',
    pad: 'No new buttons: GOD → Teleport → Places → Lantern Walk / Glass Lodge / Pollen Dome / Lavender Arch / Pillar Garden, then FIRE at ropes, panes, cores and stone.',
    phone: 'No new buttons: ☰ GOD → Teleport → Places → Lantern Walk / Glass Lodge / Pollen Dome / Lavender Arch / Pillar Garden, then FIRE at ropes, panes, cores and stone.',
  },
  tryIt: 'time 21:30; walkway walk; wait 4; walkway pods; wait 5; walkway cut',
});

registerCodex({
  id: 'B14',
  title: 'Violet forest',
  pitch: 'The first strange place: purple woods that glow at night and remember your crash in light.',
  category: 'Biomes',
  feature: NAME,
  controls: {
    pc: 'No new keys: Tab → Teleport → Biomes → Violet forest (or Places → Lantern Grove / Violet Lake). At night anything crashing or flying through the woods leaves a ribbon of glowing pollen for 30 s; shoot, ram or fly through a lantern tree\'s pods and they pop like fireworks, setting off the trees around them.',
    pad: 'No new buttons: GOD → Teleport → Places → Lantern Grove (FIRE at the pods).',
    phone: 'No new buttons: ☰ GOD → Teleport → Places → Lantern Grove (FIRE at the pods).',
  },
  tryIt: 'time 23:00; biome go violet agl 40; fly jumbo agl 18 speed 90',
});
