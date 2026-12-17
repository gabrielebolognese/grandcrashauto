/**
 * B06 · Jungle live module (feature `jungle`, def src/terrain/biomes/defs/b06-jungle.ts). B06-rope so far:
 *  - RAVINES are terrain (the def carves them, src/terrain/gen/jungleSites.ts); ROPE BRIDGES span most of them:
 *    verlet hemp + planks you can drive across (they sag under the car), shoot (a rope lets go, the deck flips; both =
 *    the halves swing down and slap the walls) or blow at a gate (the span drops from that side). ropebridge.ts.
 *  - A generic site streamer (streamer.ts) builds them within view (B06 adds temples / falls as more kinds).
 * Commands: ropebridge, ravine · places jungle.ropebridge / jungle.ravine · Codex B06-rope · gca.json().features.jungle.
 */
import * as THREE from 'three';
import { CONFIG } from '../../config';
import { reportError } from '../../core/debugOverlay';
import { len2 } from '../../core/math';
import type { GameContext } from '../../game/contracts';
import { registerFeature, type FeatureSystem } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerAimProvider, registerCodex, registerGodItem, registerPlace, registerTargetProvider, type PlaceDef } from '../../game/registry';
import { biomeIndexOf } from '../../terrain/biomes/registry';
import { sampleBiome } from '../../terrain/gen/field';
import { greatFallsOf, JFALLS, type FallsSite } from '../../terrain/gen/jungleFalls';
import { JTEMPLE, templeAt, templeBase, templeCached, type TempleSite } from '../../terrain/gen/jungleSites';
import { JSITES, JUNGLE_STATS, ravineOf, ravineOffset, ropeBridgeAt, ropeBridgeCached, ropeBridgeCell, type Ravine, type RopeBridgeSite } from '../../terrain/gen/jungleSites';
import { installJungleSites } from '../../terrain/gen/jungleSitesSampler';
import { jungleSampler } from '../../terrain/gen/jungleSites';
import { warmVioletMaterials } from '../biome-violet/structures/kit';
import { weaponDef } from '../weapons/registry';
import { CFG } from './config';
import { StoneBalls } from './balls';
import { JungleFalls, type FallsRt } from './falls';
import { FarFalls } from './farfalls';
import { Lianas } from './lianas';
import { campWarmList, JungleCamp, type CampHooks } from './camp';
import { campAt, campCached, JCAMP, type CampSite } from '../../terrain/gen/jungleSites';
import { warmMaterials } from '../../core/warm';
import { ParrotFlock } from './parrots';
import { JungleTemple, type TempleHooks } from './temple';
import type { DamageInput } from '../damage/types';
import { JungleBridge, ropeBridgeDriveIn } from './ropebridge';
import { SiteStreamer, type SiteRef, type SiteSource, type SiteStructure } from './streamer';

const NAME = 'jungle';

interface JRef extends SiteRef {
  /** Rope bridges (kind 'ropebridge'); temple refs carry a placeholder here and the site in `temple`. */
  site: RopeBridgeSite;
  temple?: TempleSite;
  /** B06-b research camps (kind 'camp'). */
  camp?: CampSite;
}

function campRef(c: CampSite): JRef {
  return { kind: 'camp', key: `camp.${c.key}`, x: c.x, z: c.z, site: null as unknown as RopeBridgeSite, camp: c };
}

function templeRef(t: TempleSite): JRef {
  return { kind: 'temple', key: `temple.${t.key}`, x: t.x, z: t.z, site: null as unknown as RopeBridgeSite, temple: t };
}

// module augmentation: B06 events
declare module '../../core/events' {
  interface GameEvents {
    /** B06: a temple's golden shrine was hit: stone balls released (LOCAL point at the top of the stairs). */
    'jungle.idol': { position: THREE.Vector3; count: number };
    /** B06: a big blast in the jungle launched the parrots and felled a ring of trees (LOCAL centre). */
    'jungle.canopyBurst': { position: THREE.Vector3; radius: number; birds: number };
    /** B06: a temple tier gave way (D03): the tiers above slump. */
    'jungle.templeCollapse': { key: string; name: string; tier: number };
  }
}

const _f = new THREE.Vector3();
const _f2 = new THREE.Vector3();

function refOf(s: RopeBridgeSite): JRef {
  return { kind: 'ropebridge', key: `ropebridge.${s.key}`, x: s.x, z: s.z, site: s };
}

class Jungle implements FeatureSystem {
  readonly name = NAME;
  readonly structures: SiteStreamer<JRef>;
  /** B06 waterfalls (falls.ts). */
  readonly falls: JungleFalls;
  /** B06-b Thunder Falls on the horizon (farfalls.ts). */
  readonly farFalls: FarFalls;
  /** B06-b vines between the canopy trees (lianas.ts). */
  readonly lianas: Lianas;
  private offs: (() => void)[] = [];
  private nearT = 0;
  /** The jungle is within reach of the focus (checked every second). */
  isNear = false;
  /** B06 temple stone balls + the canopy-burst parrots. */
  readonly balls: StoneBalls;
  readonly parrots: ParrotFlock;
  /** The canopy burst's felling ring (LOCAL centre), cooldown. */
  private ring = { on: false, x: 0, y: 0, z: 0, r0: 0, r1: 0, t: 0, dur: 1, step: 0 };
  private burstCd = 0;
  private burstToastT = 0;
  private hitIn: Readonly<DamageInput> | null = null;
  private readonly hitEach = (s: SiteStructure) => {
    if (s.kind === 'temple' && this.hitIn) (s as JungleTemple).hit(this.hitIn);
    else if (s.kind === 'camp' && this.hitIn) (s as JungleCamp).hit(this.hitIn);
  };
  readonly templeHooks: TempleHooks = {
    onIdol: (t) => this.idol(t),
    onCollapse: (t, tier) => {
      this.ctx.events.emit('jungle.templeCollapse', { key: t.key, name: t.name, tier });
      const f = this.here();
      t.toWorld(0, t.platform * 0.5, 0, _f2);
      if (f.distanceTo(_f2) < 600) {
        this.ctx.game.slowMo(0.5, 1.2);
        this.ctx.events.emit('toast', { text: `🛕 ${t.name}: tier ${tier + 1} gives way, the tiers above slump down the stairs`, ms: 2600 });
      }
    },
  };
  readonly campHooks: CampHooks = {
    onFuel: (c) => {
      c.fuelPoint(_f2);
      if (this.here().distanceTo(_f2) < 400) this.ctx.game.slowMo(0.4, 1.3);
      this.ctx.events.emit('toast', { text: `⛽ ${c.name}: the fuel dump goes up, drum after drum`, ms: 2600 });
    },
    onBalloon: (c) => this.ctx.events.emit('toast', { text: `🎈 ${c.name}: the weather balloon breaks free and drifts up into the sky`, ms: 2600 }),
  };
  /** The showcase temple (places / temple go from anywhere). */
  templeShow: JRef | null = null;
  /** B06-b the showcase research camp (camp go from anywhere). */
  campShow: JRef | null = null;
  private findingT: Generator<void, void, void> | null = null;
  /** The showcase Thunder Falls (places / falls go from anywhere), found once. */
  thunder: FallsRt | null = null;
  private built = false;
  /** Player touch state (LOCAL last focus, speed m/s, mass kg). */
  private touchLast = new THREE.Vector3();
  private touchHas = false;
  private touchSpeed = 0;
  private touchMass = 0;
  private readonly touchEach = (s: SiteStructure) => s.touch?.(this.touchLast, this.touchSpeed, this.touchMass);
  private rayO = new THREE.Vector3();
  private rayD = new THREE.Vector3();
  private readonly rayEach = (s: SiteStructure) => s.ray?.(this.rayO, this.rayD);
  /** The showcase bridge (Teleport place from anywhere), found in the background. */
  showcase: JRef | null = null;
  private finding: Generator<void, void, void> | null = null;

  constructor(private ctx: GameContext) {
    const source: SiteSource<JRef> = {
      owner: 'jungle.structures',
      kinds: ['ropebridge', 'temple', 'camp'],
      cell: (kind) => (kind === 'temple' ? JTEMPLE.cell : kind === 'camp' ? JCAMP.cell : ropeBridgeCell()),
      siteOfCell: (kind, i, j, seed) => {
        if (kind === 'temple') {
          const t = templeAt(i, j, seed);
          return t ? templeRef(t) : null;
        }
        if (kind === 'camp') {
          const c = campAt(i, j, seed);
          return c ? campRef(c) : null;
        }
        const s = ropeBridgeAt(i, j, seed);
        return s ? refOf(s) : null;
      },
      cached: (kind, i, j, seed) => (kind === 'temple' ? templeCached(i, j, seed) : kind === 'camp' ? campCached(i, j, seed) : ropeBridgeCached(i, j, seed)),
      view: (kind) => (CFG.structures.view[kind] ?? 1500) * (ctx.quality.level === 'low' ? 0.75 : 1),
      near: () => CFG.structures.on && (ctx.terrain?.biomeWeightNear?.(NAME, CFG.structures.reach) ?? 0) > 0,
    };
    this.structures = new SiteStreamer(ctx, source);
    this.falls = new JungleFalls(ctx);
    this.farFalls = new FarFalls(ctx, this.falls);
    this.lianas = new Lianas(ctx);
    this.balls = new StoneBalls(ctx);
    this.parrots = new ParrotFlock(ctx);
  }

  init(): void {
    const ctx = this.ctx;
    installJungleSites();
    this.structures.register('ropebridge', (ref) => new JungleBridge(ctx, ref.site));
    this.structures.register('temple', (ref) => (ref.temple ? new JungleTemple(ctx, ref.temple, this.templeHooks) : null));
    this.structures.register('camp', (ref) => (ref.camp ? new JungleCamp(ctx, ref.camp, this.campHooks) : null));
    const ev = ctx.events;
    this.offs.push(
      ev.on('originShift', ({ delta }) => {
        this.touchLast.x -= delta.x;
        this.touchLast.z -= delta.z;
        this.structures.shift(delta.x, delta.z);
        this.balls.shift(delta.x, delta.z);
        this.parrots.shift(delta.x, delta.z);
        this.lianas.shift(delta.x, delta.z);
        this.ring.x -= delta.x;
        this.ring.z -= delta.z;
      }),
      ev.on('damage.hit', (e) => this.onHit(e.input, e.surface)),
      ev.on('physicsBudget.cleanup', () => this.balls.clear()),
      ev.on('qualityChanged', () => this.falls.invalidate()),
      ev.on('damage.restored', (e) => {
        if (e.near) return; // a partial restore (one chain site) is not ours
        this.structures.restore();
        this.balls.clear();
        this.lianas.restore();
      }),
      ev.on('weaponFired', (e) => {
        if (!this.structures.live.size) return;
        const k = weaponDef(e.weapon)?.projectile.kind;
        if (k !== 'hitscan' && k !== 'beam') return; // rockets / bombs hit the deck colliders (D01) instead
        this.rayO.copy(e.position);
        this.rayD.copy(e.dir);
        this.structures.forEachBuilt(this.rayEach);
      }),
    );
    this.built = true;
  }

  warmup(): void {
    warmVioletMaterials(this.ctx);
    this.falls.warmup();
    warmMaterials(this.ctx, campWarmList(this.ctx));
    this.parrots.warmup();
  }

  here(): THREE.Vector3 {
    const f = this.ctx.control?.active?.focus;
    return f ? _f.copy(f) : _f.copy(this.ctx.engine.camera.position);
  }

  update(dt: number): void {
    if (!this.built) return;
    this.nearT -= dt;
    if (this.nearT <= 0) {
      this.nearT = 1;
      this.isNear = (this.ctx.terrain?.biomeWeightNear?.(NAME, CFG.structures.reach) ?? 0) > 0;
    }
    this.structures.update(dt);
    try {
      this.falls.update(dt, this.isNear);
    } catch (err) {
      reportError('[jungle] falls', err);
    }
    try {
      this.farFalls.update(dt);
    } catch (err) {
      reportError('[jungle] far falls', err);
    }
    try {
      this.lianas.update(dt, this.isNear);
    } catch (err) {
      reportError('[jungle] lianas', err);
    }
    this.balls.update(dt);
    this.parrots.update(dt);
    this.burstCd -= dt;
    this.burstToastT -= dt;
    if (this.ring.on) this.ringStep(dt);
    if (this.structures.live.size && dt > 0) this.touchStructures(dt);
    else this.touchHas = false;
  }

  uiUpdate(): void {
    if (this.findingT) {
      const t0 = performance.now();
      try {
        while (performance.now() - t0 < 1.5) {
          if (this.findingT.next().done) {
            this.findingT = null;
            break;
          }
        }
      } catch {
        this.findingT = null;
      }
    }
    // the showcase search runs in small slices in the background (Teleport → Places from anywhere)
    if (this.finding) {
      const t0 = performance.now();
      try {
        while (performance.now() - t0 < 1.5) {
          if (this.finding.next().done) {
            this.finding = null;
            break;
          }
        }
      } catch {
        this.finding = null;
      }
    }
  }

  fixedUpdate(dt: number): void {
    if (this.built) this.structures.fixedUpdate(dt);
  }

  /** The player's weight on the bridges (by mode), speed for plank pops. */
  private touchStructures(dt: number): void {
    const f = this.here();
    if (!this.touchHas) {
      this.touchLast.copy(f);
      this.touchHas = true;
      return;
    }
    const d = f.distanceTo(this.touchLast);
    this.touchSpeed = d > 250 ? 0 : d / dt;
    const mode = String(this.ctx.control?.active?.mode ?? this.ctx.game.mode);
    const M = CFG.bridge.mass;
    this.touchMass = mode === 'plane' || mode === 'ship' || mode === 'heli' || mode === 'editor' ? 0 : (M[mode] ?? M.other);
    this.touchLast.copy(f);
    this.structures.forEachBuilt(this.touchEach);
  }

  /** Every D01 hit: temples pop blocks / fire the idol; a big blast in the jungle bursts the canopy. */
  private onHit(input: Readonly<DamageInput>, surface: string): void {
    if (this.structures.live.size) {
      this.hitIn = input;
      this.structures.forEachBuilt(this.hitEach);
      this.hitIn = null;
    }
    if (input.kind === 'explosion' && this.isNear) this.lianas.blast(input.position, Math.max(6, input.radius * 1.3));
    const B = CFG.burst;
    if (input.kind !== 'explosion' || input.radius < B.minRadius || this.burstCd > 0 || surface === 'water' || !this.isNear) return;
    const p = input.position;
    if (this.ctx.terrain?.biomeDefAt?.(p.x, p.z)?.key !== NAME) return;
    this.canopyBurst(p, input.radius);
  }

  /** The canopy burst: parrots out of the trees + a ring of falling giants (LOCAL point). */
  canopyBurst(p: THREE.Vector3, radius: number): number {
    const ctx = this.ctx;
    const B = CFG.burst;
    this.burstCd = B.cooldown;
    let gy = p.y;
    try {
      gy = ctx.world.groundHeightAt(p.x, p.z);
    } catch {
      /* keep */
    }
    const lvl = ctx.quality.level === 'low' ? 0 : ctx.quality.level === 'high' ? 2 : 1;
    const birds = B.birds[lvl] ?? 140;
    _f2.set(p.x, gy, p.z);
    this.parrots.burst(_f2, radius, birds);
    const R = this.ring;
    R.on = true;
    R.x = p.x;
    R.y = gy;
    R.z = p.z;
    R.r0 = radius * 0.7;
    R.r1 = radius * B.ringMul;
    R.t = 0;
    R.step = 0;
    R.dur = B.ringS;
    ctx.events.emit('jungle.canopyBurst', { position: _f2.clone(), radius, birds });
    if (this.burstToastT <= 0) {
      this.burstToastT = 20;
      ctx.events.emit('toast', { text: `🦜 The canopy bursts: ${birds} parrots explode out of the trees`, ms: 2400 });
    }
    return birds;
  }

  /** The felling ring grows from 0.7 to 1.7 × the blast radius: the giants crash down outward. */
  private ringStep(dt: number): void {
    const R = this.ring;
    R.t += dt;
    R.step -= dt;
    if (R.step > 0 && R.t < R.dur) return;
    R.step = 0.12;
    const k = Math.min(1, R.t / R.dur);
    _f2.set(R.x, R.y + 2, R.z);
    this.ctx.terrain?.breakAt?.(_f2, R.r0 + (R.r1 - R.r0) * k, 'explosion', 90);
    if (k >= 1) R.on = false;
  }

  /** The idol: the stone balls roll from the top of the stairs (slow-mo, toast). */
  idol(t: JungleTemple): number {
    const ctx = this.ctx;
    t.idolFired = true;
    const at = new THREE.Vector3();
    const dir = new THREE.Vector3();
    t.releasePoint(at, dir);
    const base = templeBase(t.site);
    const n = this.balls.release(t.key, at, dir, 4, { x: t.site.x, z: t.site.z, r: base.side / 2 + base.run + 6 });
    ctx.damage?.debris.burst(at, { count: 12, size: 0.7, look: 'stone', speed: 7 });
    if (this.here().distanceTo(at) < 700) ctx.game.slowMo(0.4, 1.4);
    ctx.events.emit('toast', { text: `🗿 The idol of ${t.name} is taken: ${n} stone balls (60 t each) thunder down the stairs`, ms: 3000 });
    return n;
  }

  /** Start the background search for the showcase temple near the jungle's centre (once). */
  findTemple(): void {
    if (this.templeShow || this.findingT) return;
    this.findingT = this.templeJob();
  }

  private *templeJob(): Generator<void, void, void> {
    const o = jungleOrigin(this.ctx);
    if (!o) return;
    yield;
    const C = JTEMPLE.cell;
    const seed = CONFIG.game.seed;
    const ci = Math.floor(o.x / C);
    const cj = Math.floor(o.z / C);
    let best: TempleSite | null = null;
    let bd = Infinity;
    let stopAt = 6;
    for (let ring = 0; ring <= stopAt; ring++) {
      for (let i = ci - ring; i <= ci + ring; i++) {
        for (let j = cj - ring; j <= cj + ring; j++) {
          if (Math.max(Math.abs(i - ci), Math.abs(j - cj)) !== ring) continue;
          const cached = templeCached(i, j, seed);
          const t = templeAt(i, j, seed);
          if (t) {
            const d = (t.x - o.x) ** 2 + (t.z - o.z) ** 2;
            if (d < bd) {
              bd = d;
              best = t;
              stopAt = Math.min(stopAt, ring + 1);
            }
          }
          if (!cached) yield;
        }
      }
    }
    if (best) this.templeShow = templeRef(best);
  }

  /** Start the background search for the showcase Thunder Falls around the jungle's nearest site (once). */
  findThunder(): void {
    if (this.thunder || this.finding) return;
    this.finding = this.thunderJob();
  }

  private *thunderJob(): Generator<void, void, void> {
    const o = jungleOrigin(this.ctx);
    if (!o) return;
    yield;
    const C = JFALLS.great.cell;
    const ci = Math.floor(o.x / C);
    const cj = Math.floor(o.z / C);
    const cands: FallsSite[] = [];
    for (let i = ci - 3; i <= ci + 3; i++) for (let j = cj - 3; j <= cj + 3; j++) {
      const g = greatFallsOf(i, j, CONFIG.game.seed);
      if (g) cands.push(g);
    }
    cands.sort((a, b) => (a.x - o.x) ** 2 + (a.z - o.z) ** 2 - ((b.x - o.x) ** 2 + (b.z - o.z) ** 2));
    for (const g of cands) {
      yield;
      const rt = this.falls.ensure(g);
      if (rt) {
        this.thunder = rt;
        return;
      }
    }
  }

  /** Start the background search for a showcase bridge around the jungle's nearest site (once). */
  findShowcase(): void {
    if (this.showcase || this.finding) return;
    this.finding = this.searchJob();
  }

  private *searchJob(): Generator<void, void, void> {
    const p = playerAbs(this.ctx);
    const s = this.ctx.terrain?.findBiome?.(NAME, p.x, p.z);
    if (!s) return;
    yield;
    const C = ropeBridgeCell();
    const seed = CONFIG.game.seed;
    const ci = Math.floor(s.ax / C);
    const cj = Math.floor(s.az / C);
    let best: RopeBridgeSite | null = null;
    let bd = Infinity;
    let stopAt = 10;
    for (let ring = 0; ring <= stopAt; ring++) {
      for (let i = ci - ring; i <= ci + ring; i++) {
        for (let j = cj - ring; j <= cj + ring; j++) {
          if (Math.max(Math.abs(i - ci), Math.abs(j - cj)) !== ring) continue;
          const cached = ropeBridgeCached(i, j, seed);
          const b = ropeBridgeAt(i, j, seed);
          if (b) {
            const d = (b.x - s.ax) ** 2 + (b.z - s.az) ** 2;
            if (d < bd) {
              bd = d;
              best = b;
              stopAt = Math.min(stopAt, ring + 1);
            }
          }
          if (!cached) yield;
        }
      }
    }
    if (best) this.showcase = refOf(best);
  }

  dispose(): void {
    for (const f of this.offs) f();
    this.offs.length = 0;
    this.structures.dispose();
    this.falls.dispose();
    this.farFalls.dispose();
    this.lianas.dispose();
    this.balls.dispose();
    this.parrots.dispose();
    this.findingT = null;
    this.finding = null;
    this.built = false;
  }
}

let sys: Jungle | null = null;
registerFeature({ name: NAME, ids: ['B06', 'B06-rope'], slot: 'postVehicle', create: (ctx) => (sys = new Jungle(ctx)) });

// ─────────────────────────────── helpers ───────────────────────────────

const compass = (dx: number, dz: number) => ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'][Math.round(((Math.atan2(dx, -dz) * 180) / Math.PI + 360) / 45) % 8];
const km = (m: number) => (m >= 1000 ? `${(m / 1000).toFixed(1)} km` : `${Math.round(m)} m`);

function playerAbs(ctx: GameContext): { x: number; z: number } {
  const p = sys ? sys.here() : ctx.engine.camera.position;
  return { x: p.x + ctx.origin.offset.x, z: p.z + ctx.origin.offset.z };
}

function jungleDominant(ax: number, az: number): boolean {
  const ji = biomeIndexOf(NAME);
  return ji >= 0 && sampleBiome(ax, az, CONFIG.game.seed).a === ji;
}

/** The nearest rope bridge: around the player (in / near the jungle) or around the jungle's nearest site. */
function nearestBridge(ctx: GameContext): { ref: JRef; far: boolean } | null {
  if (!sys) return null;
  const p = playerAbs(ctx);
  let ox = p.x;
  let oz = p.z;
  let far = false;
  if (!jungleDominant(p.x, p.z) && (ctx.terrain?.biomeWeightNear?.(NAME, 6000) ?? 0) <= 0) {
    const sc = sys.showcase;
    if (sc) return { ref: sc, far: true };
    const s = ctx.terrain?.findBiome?.(NAME, p.x, p.z);
    if (!s) return null;
    ox = s.ax;
    oz = s.az;
    far = true;
  }
  const ref = sys.structures.nearestSite('ropebridge', ox, oz, 12000, 600);
  if (ref && far && !sys.showcase) sys.showcase = ref;
  return ref ? { ref, far } : null;
}

/** The nearest BUILT bridge to the player (commands that act on it). */
function builtBridge(): JungleBridge | null {
  return (sys?.structures.built('ropebridge')[0] as JungleBridge | undefined) ?? null;
}

/** The nearest ravine (ABSOLUTE) to a point: cells outward. */
function nearestRavine(ax: number, az: number, rings = 8): Ravine | null {
  const C = JSITES.ravine.cell;
  const seed = CONFIG.game.seed;
  const ci = Math.floor(ax / C);
  const cj = Math.floor(az / C);
  let best: Ravine | null = null;
  let bd = Infinity;
  for (let ring = 0; ring <= rings; ring++) {
    for (let i = ci - ring; i <= ci + ring; i++) {
      for (let j = cj - ring; j <= cj + ring; j++) {
        if (Math.max(Math.abs(i - ci), Math.abs(j - cj)) !== ring) continue;
        const r = ravineOf(i, j, seed);
        if (!r || !jungleDominant(r.x, r.z)) continue;
        const d = (r.x - ax) ** 2 + (r.z - az) ** 2;
        if (d < bd) {
          bd = d;
          best = r;
        }
      }
    }
    if (best && ring >= 1) break;
  }
  return best;
}

/** A viewpoint on a ravine's rim, half way along, looking down its length (ABSOLUTE). */
function ravineView(r: Ravine): { x: number; z: number; heading: number } {
  const s = -0.55 * r.L;
  const off = ravineOffset(r, s) + r.hw * 1.25;
  const x = r.x + r.ux * s - r.uz * off;
  const z = r.z + r.uz * s + r.ux * off;
  return { x, z, heading: ((Math.atan2(r.ux, -r.uz) * 180) / Math.PI + 360) % 360 };
}

// ─────────────────────────────── commands ───────────────────────────────

registerAgentCommand(
  'ropebridge',
  (args, _raw, ctx) => {
    const S = sys;
    if (!S) return 'error: the jungle module is not running';
    const sub = (args[0] ?? '').toLowerCase();
    if (sub === 'stats') {
      const st = S.structures.stats;
      return `🌉 rope bridges: ${st.live} built (${st.built} so far, ${st.disposed} unloaded, ${st.failed} failed) · site search ${JSON.stringify(JUNGLE_STATS)}`;
    }
    if (sub === 'list') {
      const p = playerAbs(ctx);
      const out: string[] = [];
      for (const s of S.structures.built('ropebridge')) out.push(`${s.info()} · ${km(len2(s.ax - p.x, s.az - p.z))} ${compass(s.ax - p.x, s.az - p.z)}`);
      return out.length ? out.join('\n') : 'no rope bridge built around you (ropebridge go)';
    }
    const n = nearestBridge(ctx);
    if (!n) return 'error: no rope bridge found (the jungle is ring 1, south across the Halcyon Sea: biome go jungle first)';
    const site = n.ref.site;
    if (sub === '' || sub === 'info') {
      const p = playerAbs(ctx);
      const b = S.structures.get(n.ref.key);
      return `🌉 nearest rope bridge ${site.key}: ${km(len2(site.x - p.x, site.z - p.z))} ${compass(site.x - p.x, site.z - p.z)} · ${Math.round(site.span)} m across a ravine, ${Math.round(site.air)} m of air · at ${Math.round(site.x)} ${Math.round(site.z)}${b ? ` · ${b.info()}` : ' · (builds within view)'} · ropebridge go`;
    }
    if (sub === 'go' || sub === 'drive') {
      const a = ropeBridgeDriveIn(site, 26);
      S.structures.expect(n.ref);
      if (ctx.control?.active?.mode !== 'car') ctx.commands.exec('become car');
      const res = ctx.commands.exec(`teleport at ${a.x.toFixed(1)} ${a.z.toFixed(1)} agl 0.6 heading ${Math.round(a.heading)}`);
      if (res.startsWith('error')) return res;
      return `🌉 rope bridge ${site.key}: your car faces its gate 26 m ahead, ${Math.round(site.span)} m of planks over a ${Math.round(site.air)} m drop · gas (under ~40 km/h it just sways; faster, planks pop off) · ropebridge cut = snap both ropes when you are half way (left / right = one side: the deck flips) · ropebridge drop = blow the far gate`;
    }
    if (sub === 'walk' || sub === 'foot') {
      const a = ropeBridgeDriveIn(site, 2.5);
      S.structures.expect(n.ref);
      if (ctx.control?.active?.mode !== 'foot') ctx.commands.exec('become foot');
      const res = ctx.commands.exec(`teleport at ${a.x.toFixed(1)} ${a.z.toFixed(1)} agl 0.3 heading ${Math.round(a.heading)}`);
      if (res.startsWith('error')) return res;
      return `🌉 rope bridge ${site.key}: on foot at the gate, the planks start right ahead (they bob under every step) · ropebridge cut when you are in the middle (run!)`;
    }
    const b = (S.structures.get(n.ref.key) as JungleBridge | null) ?? builtBridge();
    if (!b) return 'error: the rope bridge is not built yet (ropebridge go first, then wait a second)';
    if (sub === 'cut' || sub === 'snap') {
      const side = args[1] === 'left' || args[1] === 'right' ? args[1] : 'both';
      return b.cut(side)
        ? `✂️ the ropes of ${b.site.key} snap (${side === 'both' ? 'both sides: the halves swing down into the ravine' : `${side} side: the deck flips and hangs from the other rope`})`
        : 'error: that bridge is already broken (Tab → World → Restore destruction)';
    }
    if (sub === 'drop' || sub === 'gate') {
      const p = sys!.here();
      const o = ctx.origin.offset;
      const dA = (b.site.ax - o.x - p.x) ** 2 + (b.site.az - o.z - p.z) ** 2;
      const dB = (b.site.bx - o.x - p.x) ** 2 + (b.site.bz - o.z - p.z) ** 2;
      const which = args[1] === 'a' || args[1] === 'near' ? (dA < dB ? 0 : 1) : args[1] === 'b' || args[1] === 'far' ? (dA < dB ? 1 : 0) : dA < dB ? 1 : 0;
      const gx = (which ? b.site.bx : b.site.ax) - o.x;
      const gz = (which ? b.site.bz : b.site.az) - o.z;
      let gy = 0;
      try {
        gy = ctx.world.groundHeightAt(gx, gz);
      } catch {
        gy = 0;
      }
      ctx.fx.blast?.({ position: new THREE.Vector3(gx, gy + 2, gz), radius: 7, fireball: 3, damage: false, source: 'jungle.ropebridge', fires: false });
      return b.dropEnd(which as 0 | 1) ? `💥 the ${which === (dA < dB ? 1 : 0) ? 'far' : 'near'} gate blows: the whole span drops from that side and swings down against the ravine wall` : 'error: that gate is already down';
    }
    return 'error: ropebridge [info|go|walk|cut [left|right]|drop [near|far]|list|stats]';
  },
  'ropebridge [info|go|walk|cut [left|right]|drop [near|far]|list|stats] · the jungle rope bridges (60–220 m of verlet hemp and planks over the ravines, ring 1 south): nearest one, distance / span / drop · go = your car 26 m before its gate, facing the span (drive across: it sags under the car) · walk = on foot at the gate · cut = snap both ropes in the middle (left / right = one side: the deck flips) · drop = blow the far gate (near = yours): the span swings down against the wall · list = built ones · stats',
  { feature: NAME },
);

registerAgentCommand(
  'ravine',
  (args, _raw, ctx) => {
    if (!sys) return 'error: the jungle module is not running';
    const p = playerAbs(ctx);
    let ox = p.x;
    let oz = p.z;
    if (!jungleDominant(p.x, p.z)) {
      const s = ctx.terrain?.findBiome?.(NAME, p.x, p.z);
      if (!s) return 'error: no jungle found (biome go jungle)';
      ox = s.ax;
      oz = s.az;
    }
    const r = nearestRavine(ox, oz);
    if (!r) return 'error: no ravine found near you';
    const v = ravineView(r);
    if ((args[0] ?? '') === 'go') {
      const res = ctx.commands.exec(`teleport at ${v.x.toFixed(1)} ${v.z.toFixed(1)} agl 3 heading ${Math.round(v.heading)}`);
      if (res.startsWith('error')) return res;
      return `🏞️ jungle ravine ${r.ci}_${r.cj}: you stand on its rim looking down its length (${Math.round(2 * r.L)} m long, up to ${Math.round(2 * r.hw)} m across and ${Math.round(r.D)} m deep) · ropebridge go for the bridge across it`;
    }
    return `🏞️ nearest jungle ravine ${r.ci}_${r.cj}: ${km(len2(r.x - p.x, r.z - p.z))} ${compass(r.x - p.x, r.z - p.z)} · ${Math.round(2 * r.L)} m long, ${Math.round(2 * r.hw)} m across, ${Math.round(r.D)} m deep · ravine go`;
  },
  'ravine [go] · the nearest jungle ravine (520–840 m long, 70–190 m across, 34–72 m deep: most carry a rope bridge) · go = stand on its rim looking down its length',
  { feature: NAME },
);

// ─────────────────────────────── B06 · temples, the idol, the canopy burst ───────────────────────────────

/** The nearest temple (ref): around the player in the jungle, else the showcase near the jungle centre. */
function nearestTemple(ctx: GameContext, great = false): JRef | null {
  const S = sys;
  if (!S) return null;
  const o = jungleOrigin(ctx);
  if (!o) return null;
  if (great) {
    // rings of temple cells until a great one (memoized; ~1–2 ms per cold cell)
    const C = JTEMPLE.cell;
    const seed = CONFIG.game.seed;
    const ci = Math.floor(o.x / C);
    const cj = Math.floor(o.z / C);
    let best: TempleSite | null = null;
    let bd = Infinity;
    for (let ring = 0; ring <= 9; ring++) {
      for (let i = ci - ring; i <= ci + ring; i++) {
        for (let j = cj - ring; j <= cj + ring; j++) {
          if (Math.max(Math.abs(i - ci), Math.abs(j - cj)) !== ring) continue;
          const t = templeAt(i, j, seed);
          if (!t || !t.great) continue;
          const d = (t.x - o.x) ** 2 + (t.z - o.z) ** 2;
          if (d < bd) {
            bd = d;
            best = t;
          }
        }
      }
      if (best) break;
    }
    return best ? templeRef(best) : null;
  }
  if (o.far && S.templeShow) return S.templeShow;
  const ref = S.structures.nearestSite('temple', o.x, o.z, 14000, 800);
  if (ref && o.far) S.templeShow = ref;
  return ref;
}

/** The temple of a ref, built now (streamer flush). */
function builtTemple(ref: JRef): JungleTemple | null {
  const S = sys;
  if (!S) return null;
  S.structures.expect(ref);
  let t = S.structures.get(ref.key) as JungleTemple | null;
  if (!t?.mesh) {
    S.structures.flush(600);
    t = S.structures.get(ref.key) as JungleTemple | null;
  }
  return t?.mesh ? t : null;
}

function templeGo(ctx: GameContext, ref: JRef, dist: number, mode: string): string {
  const t = ref.temple!;
  const base = templeBase(t);
  const c = Math.cos(t.yaw);
  const sn = Math.sin(t.yaw);
  const f = base.side / 2 + base.run + dist;
  const x = t.x + sn * f;
  const z = t.z + c * f;
  const heading = ((Math.atan2(-sn, c) * 180) / Math.PI + 360) % 360;
  sys?.structures.expect(ref);
  const cur = String(ctx.control?.active?.mode ?? ctx.game.mode);
  if (mode === 'air') {
    if (cur !== 'plane') ctx.commands.exec('become viper');
    return ctx.commands.exec(`teleport at ${Math.round(x + sn * 600)} ${Math.round(z + c * 600)} agl 120 heading ${Math.round(heading)} speed 60`);
  }
  if (mode === 'foot' || mode === 'hero') {
    if (cur !== mode) ctx.commands.exec(`become ${mode}`);
  } else if (cur === 'plane' || cur === 'ship' || cur === 'heli') ctx.commands.exec('become car');
  return ctx.commands.exec(`teleport at ${x.toFixed(1)} ${z.toFixed(1)} agl 0.8 heading ${Math.round(heading)}`);
}

registerAgentCommand(
  'temple',
  (args, _raw, ctx) => {
    const S = sys;
    if (!S) return 'error: the jungle module is not running';
    const words = args.map((a) => a.toLowerCase());
    const great = words.includes('great');
    const w = words.filter((a) => a !== 'great');
    const sub = w[0] ?? 'info';
    if (sub === 'list') {
      const p = playerAbs(ctx);
      const out: string[] = [];
      for (const s of S.structures.built('temple')) out.push(`${s.info()} · ${km(len2(s.ax - p.x, s.az - p.z))} ${compass(s.ax - p.x, s.az - p.z)}`);
      return out.length ? out.join('\n') : 'no temple built around you (temple go)';
    }
    const ref = nearestTemple(ctx, great);
    if (!ref?.temple) return `error: no ${great ? 'great ' : ''}temple found (the jungle is ring 1, south across the Halcyon Sea: biome go jungle first)`;
    const t = ref.temple;
    const base = templeBase(t);
    const H = Math.round((Math.ceil((t.top - t.y) / t.b) * t.b + t.layers * t.b) + (t.n - 1) * t.layers * t.b + (t.great ? 11 : 9));
    if (sub === 'info') {
      const p = playerAbs(ctx);
      const b = S.structures.get(ref.key);
      return `🛕 ${t.name} (${t.key}): ${km(len2(t.x - p.x, t.z - p.z))} ${compass(t.x - p.x, t.z - p.z)} · ${t.n} tiers of ${t.b} m blocks, ${Math.round(base.side)} m wide, ~${H} m to the golden shrine · at ${Math.round(t.x)} ${Math.round(t.z)}${b ? ` · ${b.info()}` : ' · (builds within view)'} · temple go · idol`;
    }
    if (sub === 'go') {
      const mode = w[1] === 'air' || w[1] === 'fly' ? 'air' : w[1] === 'foot' || w[1] === 'walk' ? 'foot' : w[1] === 'hero' ? 'hero' : 'car';
      const res = templeGo(ctx, ref, t.great ? 160 : 110, mode);
      if (res.startsWith('error')) return res;
      return `🛕 ${t.name}: ${mode === 'air' ? 'a Viper 700 m out, 120 m up, facing it' : `${Math.round(t.great ? 160 : 110)} m in front of its stairs`} · ${t.n} tiers, ~${H} m to the golden shrine · rockets blow blocks out of the faces (a tier that loses a third of its shell gives way: the tiers above slump) · hit the golden shrine (or: idol) and 4 stone balls roll down the stairs · temple blast · temple collapse`;
    }
    const tb = builtTemple(ref);
    if (!tb) return 'error: the temple is not built yet (temple go first, then wait a second)';
    if (sub === 'idol' || sub === 'balls') {
      if (tb.idolFired) tb.idolFired = false;
      const n = S.idol(tb);
      return `🗿 the idol of ${tb.name} is taken: ${n} stone balls (6 m, 60 t) roll down the stairs and on through the jungle (they freeze after ${CFG.balls.freezeS} s; jungle state: ballsBest = metres rolled)`;
    }
    if (sub === 'collapse' || sub === 'slump') {
      const tier = Number(w[1]);
      return tb.collapseTier(Number.isFinite(tier) && tier >= 0 ? tier : 1) ? `🛕 ${tb.name}: tier ${(Number.isFinite(tier) && tier >= 0 ? tier : 1) + 1} blows out and gives way: everything above it slumps down the stairs` : 'error: that tier is already gone (Tab → World → Restore destruction)';
    }
    if (sub === 'blast' || sub === 'rockets') {
      // three rocket-sized blasts walking up the front face, 0.35 s apart (blocks fly)
      const dmg = ctx.damage;
      if (!dmg) return 'error: no damage system';
      const p = new THREE.Vector3();
      for (let k = 0; k < 3; k++) {
        const y = tb.tierTop[Math.min(tb.tierTop.length - 1, 1 + k)] - t.b * 1.2;
        const s = Math.min(t.n - 1, 1 + k);
        const half = ((t.T + 2 * t.inset * (t.n - 1 - s)) * t.b) / 2;
        tb.toWorld((k - 1) * t.b * 2.5, y, half + 1, p);
        dmg.schedule({ position: p.clone(), radius: 8, impulse: 9000, kind: 'explosion', source: 'jungle.temple', damage: 170, legacyEvent: true }, 0.35 * k);
      }
      ctx.fx.blast?.({ position: p, radius: 6, fireball: 3, damage: false, source: 'jungle.temple', fires: false });
      return `💥 three rockets hit the front of ${tb.name}: blocks blow out of the faces (${tb.popsTotal} so far) · temple collapse = drop the upper tiers · idol = the stone balls`;
    }
    return 'error: temple [info|go [car|foot|hero|air]|blast|collapse [tier]|idol|list] [great]';
  },
  'temple [info|go [car|foot|hero|air]|blast|collapse [tier]|idol|list] [great] · B06 jungle temples (stepped ruins of 4 m blocks on the hill tops, 30–80 m; "great" = the Great Temple, ~110 m): info = the nearest · go = 110 m in front of its stairs (car; foot / hero / air) · blast = three rocket hits on its front (blocks fly out of the faces) · collapse [tier] = that tier gives way (default 1: everything above slumps down the stairs) · idol = take the golden idol: 4 stone balls (6 m, 60 t) roll down the stairs and through the jungle · list = built ones',
  { feature: NAME, aliases: ['temples'] },
);

registerAgentCommand(
  'idol',
  (args, raw, ctx) => ctx.commands.exec(`temple idol${args.includes('great') ? ' great' : ''}`),
  'idol [great] · take the golden idol of the nearest jungle temple: 4 stone balls (6 m, 60 t) roll down its stairs and flatten the jungle below (= temple idol)',
  { feature: NAME },
);

registerAgentCommand(
  'canopyburst',
  (args, _raw, ctx) => {
    const S = sys;
    if (!S) return 'error: the jungle module is not running';
    const p = S.here();
    if (ctx.terrain?.biomeDefAt?.(p.x, p.z)?.key !== NAME) return 'error: you are not in the jungle (biome go jungle)';
    const r = Math.max(20, Math.min(80, Number(args[0]) || 28));
    const fwd = ctx.engine.camera.getWorldDirection(new THREE.Vector3());
    const c = p.clone().addScaledVector(fwd.setY(0).normalize(), 70);
    try {
      c.y = ctx.world.groundHeightAt(c.x, c.z) + 2;
    } catch {
      /* keep */
    }
    ctx.fx.blast?.({ position: c, radius: r * 0.6, fireball: 6, damage: false, source: 'jungle.canopy', fires: false });
    ctx.damage?.apply({ position: c, radius: r, impulse: 30000, kind: 'explosion', source: 'jungle.canopy', legacyEvent: true });
    if (!S.parrots.flying) S.canopyBurst(c, r);
    return `🦜 a ${r} m blast 70 m ahead: the canopy bursts (parrots wheel over the trees, the giants crash down in a ring)`;
  },
  'canopyburst [radius] · B06 canopy burst: a 20–80 m blast 70 m ahead of you in the jungle: up to 200 parrots burst out of the trees and wheel over the canopy, the kapok giants within ~1.7 × the radius crash down outward (any blast ≥ 20 m in the jungle does it)',
  { feature: NAME, aliases: ['parrots'] },
);

// ─────────────────────────────── B06 · waterfalls ───────────────────────────────

/** Where the jungle is for the player: their own position inside / near it, else the jungle's nearest site centre. */
function jungleOrigin(ctx: GameContext): { x: number; z: number; far: boolean } | null {
  const p = playerAbs(ctx);
  if (jungleDominant(p.x, p.z) || (ctx.terrain?.biomeWeightNear?.(NAME, 3000) ?? 0) > 0.5) return { x: p.x, z: p.z, far: false };
  const s = ctx.terrain?.findBiome?.(NAME, p.x, p.z);
  return s ? { x: s.ax, z: s.az, far: true } : null;
}

/** The Thunder Falls for commands: the cached showcase if far, else the nearest around the player (sampled now). */
function thunderFalls(ctx: GameContext): FallsRt | null {
  const S = sys;
  if (!S) return null;
  const o = jungleOrigin(ctx);
  if (!o) return null;
  if (o.far && S.thunder) return S.thunder;
  const rt = S.falls.nearestGreat(o.x, o.z, 3);
  if (rt && o.far) S.thunder = rt;
  return rt;
}

function groundAbs(ctx: GameContext, ax: number, az: number): number {
  try {
    return ctx.world.groundHeightAt(ax - ctx.origin.offset.x, az - ctx.origin.offset.z);
  } catch {
    return 0;
  }
}

function fallsLine(rt: FallsRt, p: { x: number; z: number }): string {
  const f = rt.site;
  return `${f.great ? '🌊' : '💧'} ${f.name} (${f.key}) · ${Math.round(rt.drop)} m drop, ${Math.round(f.W)} m wide${f.great ? ', a cave behind the curtain' : ''} · ${km(len2(f.x - p.x, f.z - p.z))} ${compass(f.x - p.x, f.z - p.z)}`;
}

registerAgentCommand(
  'falls',
  (args, _raw, ctx) => {
    const S = sys;
    if (!S) return 'error: the jungle module is not running';
    const sub = (args[0] ?? 'list').toLowerCase();
    if (sub === 'stats') return `🌊 falls: ${JSON.stringify(S.falls.stats)} · far (horizon) ${JSON.stringify(S.farFalls.stats)} · roar ${S.falls.nearest ? Math.round(S.falls.nearest.d) + ' m' : 'off'}`;
    if (sub === 'list' || sub === 'ls') {
      const o = jungleOrigin(ctx);
      if (!o) return 'error: no jungle found (biome go jungle)';
      const R = Number(args[1]) > 0 ? Math.min(30, Number(args[1])) * 1000 : 10000;
      const list = S.falls.listAround(o.x, o.z, R, 40);
      const p = playerAbs(ctx);
      if (!list.length) return `no waterfall within ${km(R)} of ${o.far ? 'the jungle centre' : 'you'}`;
      const great = list.filter((r) => r.site.great).length;
      return [`🌊 ${list.length} waterfalls within ${km(R)} of ${o.far ? `the jungle centre (${Math.round(o.x)} ${Math.round(o.z)})` : 'you'} (${great} Thunder Falls) · falls go = fly through Thunder Falls`, ...list.map((r) => fallsLine(r, p))].join('\n');
    }
    const p = playerAbs(ctx);
    let rt: FallsRt | null = null;
    const mode = (args[1] ?? '').toLowerCase();
    if (sub === 'near' || sub === 'nearest' || mode === 'small') {
      const o = jungleOrigin(ctx);
      if (!o) return 'error: no jungle found (biome go jungle)';
      rt = S.falls.listAround(o.x, o.z, 9000, 1).find((r) => !r.site.great) ?? S.falls.listAround(o.x, o.z, 9000, 6).find((r) => !r.site.great) ?? null;
    } else rt = thunderFalls(ctx);
    if (!rt) return 'error: no waterfall found (the jungle is ring 1, south across the Halcyon Sea: biome go jungle first)';
    const f = rt.site;
    if (sub === 'info' || sub === 'thunder') return `${fallsLine(rt, p)} · lip at ${Math.round(rt.topY)} m, pool at ${Math.round(rt.poolY)} m · at ${Math.round(f.x)} ${Math.round(f.z)} · falls go`;
    if (sub === 'go' || sub === 'fly' || sub === 'near' || sub === 'nearest') {
      if (mode === 'car' || mode === 'drive') {
        // a car on the ground 260 m out from the foot, facing the curtain
        const v = S.falls.view(rt, f.great ? 330 : 140);
        if (ctx.control?.active?.mode !== 'car') ctx.commands.exec('become car');
        const res = ctx.commands.exec(`teleport at ${v.x.toFixed(1)} ${v.z.toFixed(1)} agl 0.6 heading ${Math.round(v.heading)}`);
        return res.startsWith('error') ? res : `${f.great ? '🌊' : '💧'} ${f.name}: your car faces the ${Math.round(rt.drop)} m curtain across the pool`;
      }
      if (mode === 'top' || mode === 'lip' || mode === 'edge') {
        // a car on the creek / shelf behind the lip, facing it: drive off the edge
        const a = f.great ? -f.cave - 8 : rt.lipA - 70;
        const x = f.x + f.ux * a;
        const z = f.z + f.uz * a;
        const h = ((Math.atan2(f.ux, -f.uz) * 180) / Math.PI + 360) % 360;
        if (ctx.control?.active?.mode !== 'car') ctx.commands.exec('become car');
        const res = ctx.commands.exec(`teleport at ${x.toFixed(1)} ${z.toFixed(1)} agl 1.2 heading ${Math.round(h)}`);
        return res.startsWith('error') ? res : `${f.great ? '🌊' : '💧'} on top of ${f.name}: the river runs ahead of you to the lip, then ${Math.round(rt.drop)} m of air · gas + turbo`;
      }
      // a Viper 1 km out, level with the lip, flying at the curtain
      const v = S.falls.view(rt, f.great ? 1000 : 600);
      const agl = Math.max(30, Math.round(rt.topY - groundAbs(ctx, v.x, v.z) - (f.great ? 0 : 5)));
      if (ctx.control?.active?.mode !== 'plane') ctx.commands.exec('become viper');
      const res = ctx.commands.exec(`teleport at ${Math.round(v.x)} ${Math.round(v.z)} agl ${agl} heading ${Math.round(v.heading)} speed 70`);
      if (res.startsWith('error')) return res;
      return `${f.great ? '🌊' : '💧'} ${f.name}: Viper ${f.great ? '1 km' : '600 m'} out, level with its lip (${Math.round(rt.drop)} m drop, ${Math.round(f.W)} m wide)${f.great ? ` · dive to ~${Math.round(f.caveH * 0.6)} m above the pool and fly THROUGH the curtain: the cave behind it is ${f.caveH} m high, ${Math.round(2 * f.caveHalf)} m long, open at both ends` : ''}`;
    }
    return 'error: falls [list [km]|go [air|car|top] [small]|near|info|stats]';
  },
  'falls [list [km]|go [air|car|top]|near|info|stats] · B06 jungle waterfalls: list = every fall within 10 km of the jungle centre (or of you in the jungle) with its drop · go = a Viper 1 km from Thunder Falls (the 360–420 m curtain), level with its lip, flying at it (car = on the ground facing the curtain, top = a car on the river above the lip: drive off) · near = the nearest small fall · info · stats',
  { feature: NAME, aliases: ['waterfall', 'waterfalls', 'thunderfalls'] },
);

registerTargetProvider((words, ctx) => {
  const S = sys;
  if (!S) return null;
  const w0 = words[0] ?? '';
  const w1 = words[1] ?? '';
  const isThunder = w0 === 'thunder' || (w0 === 'falls' && !w1) || w0 === 'thunderfalls' || w0 === 'curtain';
  const isAny = w0 === 'waterfall' || (w0 === 'falls' && w1 === 'near');
  if (!isThunder && !isAny) return null;
  const rt = isAny && S.falls.nearest && S.falls.nearest.d < 3000 ? S.falls.nearest.rt : thunderFalls(ctx);
  if (!rt) return null;
  const a = S.falls.aimPoint(rt);
  return { x: a.x, z: a.z, name: rt.site.name };
}, NAME);

registerAimProvider((ax, az) => {
  const S = sys;
  if (!S) return null;
  const n = S.falls.shown.length;
  for (let i = -1; i < n; i++) {
    const rt = i < 0 ? S.thunder : S.falls.shown[i];
    if (!rt) continue;
    const a = S.falls.aimPoint(rt);
    if (Math.abs(a.x - ax) < 40 && Math.abs(a.z - az) < 40) return a.y;
  }
  return null;
}, NAME);

registerAgentState(NAME, () => {
  const S = sys;
  if (!S) return null;
  let broken = 0;
  const keys: string[] = [];
  for (const s of S.structures.built('ropebridge')) {
    keys.push(s.key);
    if ((s as JungleBridge).broken) broken++;
  }
  const nf = S.falls.nearest;
  return {
    bridges: keys.length,
    broken,
    keys,
    showcase: S.showcase?.key ?? null,
    sites: { ...JUNGLE_STATS },
    falls: S.falls.stats.shown,
    nearestFalls: nf ? { key: nf.rt.site.key, name: nf.rt.site.name, drop: Math.round(nf.rt.drop), dist: Math.round(nf.d) } : null,
    thunder: S.thunder ? { key: S.thunder.site.key, drop: Math.round(S.thunder.drop) } : null,
    crossings: S.falls.stats.crossings,
    temples: S.structures.built('temple').length,
    templeShow: S.templeShow?.key ?? null,
    camps: S.structures.built('camp').length,
    lianas: S.lianas.stats.spans,
    lianasSnapped: S.lianas.stats.snapped,
    farFalls: S.farFalls.stats.drawn,
    stormPhase: (ctxOf()?.env.stormCycle?.()?.phase ?? 0),
    balls: S.balls.stats.live,
    ballsReleased: S.balls.stats.released,
    ballsBest: Math.round(S.balls.stats.best),
    parrots: S.parrots.flying,
    bursts: S.parrots.bursts,
  };
});

// ─────────────────────────────── B06-b · research camps ───────────────────────────────

/** The nearest camp (ref): around the player in the jungle, else around the jungle's nearest site. */
function nearestCamp(ctx: GameContext): JRef | null {
  const S = sys;
  if (!S) return null;
  const o = jungleOrigin(ctx);
  if (!o) return null;
  if (o.far && S.campShow) return S.campShow;
  const ref = S.structures.nearestSite('camp', o.x, o.z, 16000, 800);
  if (ref && o.far) S.campShow = ref;
  return ref;
}

/** The camp of a ref, built now (streamer flush). */
function builtCamp(ref: JRef): JungleCamp | null {
  const S = sys;
  if (!S) return null;
  S.structures.expect(ref);
  let c = S.structures.get(ref.key) as JungleCamp | null;
  if (!c?.ready) {
    S.structures.flush(600);
    c = S.structures.get(ref.key) as JungleCamp | null;
  }
  return c?.ready ? c : null;
}

registerAgentCommand(
  'camp',
  (args, _raw, ctx) => {
    const S = sys;
    if (!S) return 'error: the jungle module is not running';
    const sub = (args[0] ?? 'info').toLowerCase();
    if (sub === 'list') {
      const p = playerAbs(ctx);
      const out: string[] = [];
      for (const s of S.structures.built('camp')) out.push(`${s.info()} · ${km(len2(s.ax - p.x, s.az - p.z))} ${compass(s.ax - p.x, s.az - p.z)}`);
      return out.length ? out.join('\n') : 'no research camp built around you (camp go)';
    }
    const ref = nearestCamp(ctx);
    if (!ref?.camp) return 'error: no research camp found (the jungle is ring 1, south across the Halcyon Sea: biome go jungle first)';
    const c = ref.camp;
    if (sub === 'info') {
      const p = playerAbs(ctx);
      const b = S.structures.get(ref.key);
      return `⛺ ${c.name} (${c.key}): ${km(len2(c.x - p.x, c.z - p.z))} ${compass(c.x - p.x, c.z - p.z)} · a research camp in a jungle clearing${c.river < 400 ? ` (${Math.round(c.river)} m from a river)` : ''} · at ${Math.round(c.x)} ${Math.round(c.z)}${b ? ` · ${b.info()}` : ' · (builds within view)'} · camp go`;
    }
    if (sub === 'go') {
      const mode = args[1] === 'air' || args[1] === 'fly' ? 'air' : args[1] === 'foot' || args[1] === 'walk' ? 'foot' : args[1] === 'heli' ? 'heli' : 'car';
      S.structures.expect(ref);
      const sn = Math.sin(c.yaw), cs = Math.cos(c.yaw);
      const dist = mode === 'air' ? 700 : 62;
      const x = c.x + sn * dist, z = c.z + cs * dist;
      const heading = Math.round((((Math.atan2(-sn, cs) * 180) / Math.PI) + 360) % 360);
      const cur = String(ctx.control?.active?.mode ?? ctx.game.mode);
      let res: string;
      if (mode === 'air') {
        if (cur !== 'plane') ctx.commands.exec('become viper');
        res = ctx.commands.exec(`teleport at ${Math.round(x)} ${Math.round(z)} agl 140 heading ${heading} speed 60`);
      } else {
        if (mode === 'foot' && cur !== 'foot') ctx.commands.exec('become foot');
        else if (mode === 'car' && cur !== 'car') ctx.commands.exec('become car');
        res = ctx.commands.exec(`teleport at ${x.toFixed(1)} ${z.toFixed(1)} agl 0.8 heading ${heading}`);
      }
      if (res.startsWith('error')) return res;
      return `⛺ ${c.name}: ${mode === 'air' ? 'a Viper 700 m out, 140 m up, facing it' : '62 m in front of the camp, facing it'} · a lab hut on stilts, a 21 m radio mast with a blinking beacon, a water tower, 3 tents, a helipad and a FUEL DUMP of 8 drums (right side): drive into the drums or shoot them and they go off in a chain · a weather balloon on a 26 m tether · camp fuel · camp mast · camp balloon`;
    }
    const cb = builtCamp(ref);
    if (!cb) return 'error: the camp is not built yet (camp go first, then wait a second)';
    if (sub === 'fuel' || sub === 'drums' || sub === 'boom') return cb.igniteFuel() ? `⛽ ${cb.name}: a drum lights: the fuel dump goes up in a chain, the empty drums rocket into the air` : 'error: the fuel dump is already gone (Tab → World → Restore destruction)';
    if (sub === 'mast' || sub === 'topple') return cb.toppleMast() ? `📡 ${cb.name}: the radio mast's foot blows: 21 m of red-and-white lattice comes down (the guy wires go slack, the balloon lets go)` : 'error: the mast is already down';
    if (sub === 'balloon' || sub === 'free') return cb.freeBalloon() ? `🎈 ${cb.name}: the weather balloon breaks free and drifts up into the sky with the wind (shoot it: it bursts)` : 'error: the balloon is already gone';
    return 'error: camp [info|go [car|foot|air]|fuel|mast|balloon|list]';
  },
  'camp [info|go [car|foot|air]|fuel|mast|balloon|list] · B06-b jungle research camps (one per ~4.6 km of jungle, in their own clearing, often by a river): a lab hut on stilts, a 21 m radio mast with a blinking beacon and guy wires, a water tower, 3 canvas tents, crates, a generator, a satellite dish, a helipad and a fuel dump of 8 drums · info = the nearest · go = 62 m in front of it (car; foot / air = a Viper 700 m out) · fuel = light the dump (the drums blow in a chain, empty drums rocket up) · mast = blow its foot (D03 topple) · balloon = cut the weather balloon loose · list = built ones. Any blast flattens tents, flings crates and lights drums; driving into the drums at speed sets them off',
  { feature: NAME, aliases: ['researchcamp'] },
);

// ─────────────────────────────── B06-b · lianas + the afternoon storm ───────────────────────────────

registerAgentCommand(
  'lianas',
  (args, _raw, ctx) => {
    if (!sys) return 'error: the jungle module is not running';
    const S = sys;
    const sub = (args[0] ?? '').toLowerCase();
    const st = S.lianas.stats;
    if (sub === 'go' || sub === 'drive') {
      const p = playerAbs(ctx);
      if (!jungleDominant(p.x, p.z)) return 'error: no jungle under you: biome go jungle first, wait ~2 s for the vines, then lianas go';
      const low = S.lianas.nearestLow(S.here());
      if (!low) return 'error: no low vine strung around you yet (wait ~2 s near the canopy trees; low quality has no vines)';
      const o = ctx.origin.offset;
      const back = 40;
      const x = low.x - low.uz * back + o.x;
      const z = low.z + low.ux * back + o.z;
      const heading = Math.round((((Math.atan2(low.uz, -low.ux) * 180) / Math.PI) % 360 + 360) % 360);
      if (ctx.control?.active?.mode !== 'car') ctx.commands.exec('become car');
      const res = ctx.commands.exec(`teleport at ${x.toFixed(1)} ${z.toFixed(1)} agl 0.6 heading ${heading}`);
      if (res.startsWith('error')) return res;
      return `🌿 a low liana hangs across the forest floor 40 m ahead (its lowest point ${Math.round(low.y - (ctx.world.groundHeightAt?.(low.x, low.z) ?? low.y))} m up): gas through it and it snaps · lianas snap = tear the nearest ones`;
    }
    if (sub === 'snap' || sub === 'cut' || sub === 'tear') {
      const n = Math.max(1, Math.min(60, Number(args[1]) || 6));
      const k = S.lianas.snapNear(S.here(), n);
      return k ? `🌿 ${k} liana${k > 1 ? 's' : ''} snap and drop as hanging strands (Tab → World → Restore destruction regrows them)` : 'error: no intact liana around you (they hang between the canopy trees in the jungle; not on low quality)';
    }
    return `🌿 lianas: ${st.spans} vines strung between ${st.trees} canopy trees around you, ${st.strands} hanging strands, ${st.snapped} snapped this session · lianas go = drive at a low one · lianas snap [n]`;
  },
  'lianas [info|go|snap [n]] · B06-b vines strung between the jungle canopy trees (thin sagging spans just under the crowns, ~1 in 5 hangs low across the floor): info = counts around you · go = your car 40 m before the nearest low vine, facing it · snap = tear the n nearest (default 6). Anything fast through a vine (car, plane, hero) or a blast tears it: leaves burst, both halves drop as hanging strands',
  { feature: NAME, aliases: ['vines'] },
);

registerAgentCommand(
  'afternoon',
  (args, _raw, ctx) => {
    if (!sys) return 'error: the jungle module is not running';
    const sub = (args[0] ?? '').toLowerCase();
    if (sub === 'now' || sub === 'go' || sub === 'build') {
      const p = playerAbs(ctx);
      const pre = jungleDominant(p.x, p.z) ? '' : ctx.commands.exec('biome go jungle').split('\n')[0] + ' · ';
      ctx.commands.exec('weather auto');
      ctx.commands.exec(`time ${sub === 'build' ? '13:50' : '15:40'}`);
      return `${pre}⛈️ ${sub === 'build' ? '13:50 in the jungle: in a few minutes thunderheads climb the sky (cloudy → overcast → rain → storm by ~16:00)' : '15:40 in the jungle: the thunderheads are towering, the storm breaks within a minute or two'} (auto weather; afternoon info = the cycle; most days, not all)`;
    }
    const c = ctx.env.stormCycle?.();
    const h = ctx.env.clockHours ?? 0;
    const hh = `${Math.floor(h)}:${String(Math.floor((h % 1) * 60)).padStart(2, '0')}`;
    if (!c) return `☀️ no afternoon storm cycle here (the jungle has one: storms build after 14:00) · now ${hh}`;
    const ph = ['none right now', 'thunderheads BUILDING', 'STORM', 'clearing'][c.phase] ?? '?';
    return `⛈️ afternoon storms here: build-up from ${c.build}:00, storm ~${Math.floor(c.peak)}:${c.peak % 1 ? '30' : '00'}–${Math.floor(c.clear)}:${c.clear % 1 ? '30' : '00'}, rain-out after · today: ${c.today ? 'yes' : 'a dry day'} · now ${hh}: ${ph} · weather ${ctx.env.weather?.kind ?? '?'}${ctx.settings.values.weather && ctx.settings.values.weather !== 'auto' ? ' (LOCKED: weather auto to let the cycle run)' : ''} · afternoon now | build`;
  },
  'afternoon [info|now|build] · B06-b the jungle\'s afternoon storm cycle (auto weather): from 14:00 the clouds climb a ladder (cloudy → overcast → light rain → heavy rain → storm by ~16:00), the storm holds until 18:30 and rains out by 20:00, on most days · info = today\'s cycle and phase · now = jungle (biome go jungle if needed) + 15:40 + weather auto (the storm breaks within ~2 min at the default day length) · build = 13:50 (watch it build)',
  { feature: NAME, aliases: ['thunderheads'] },
);

// ─────────────────────────────── Teleport → places ───────────────────────────────

registerPlace(
  Object.assign(
    (ctx: GameContext): PlaceDef[] => {
      if (!sys || !ctx.origin) return [];
      const S = sys;
      // near the jungle: the nearest bridge around the player (memoized cells); else the background showcase
      let ref: JRef | null = null;
      const near = (ctx.terrain?.biomeWeightNear?.(NAME, 6000) ?? 0) > 0;
      if (near) {
        const p = playerAbs(ctx);
        ref = S.structures.nearestSite('ropebridge', p.x, p.z, 6000, 25);
      }
      ref ??= S.showcase;
      const out: PlaceDef[] = [];
      // B06: Thunder Falls (the showcase one, found in the background; near the jungle: the nearest one drawn)
      const th = S.falls.shown.find((r) => r.site.great) ?? S.thunder;
      if (th) {
        const v = S.falls.view(th, 1000);
        const g = jungleSampler()?.height(v.x, v.z) ?? th.poolY;
        out.push({ id: 'jungle.thunderfalls', name: 'Thunder Falls', icon: '🌊', category: 'site', feature: NAME, ax: v.x, az: v.z, ring: 1, blurb: `a ${Math.round(th.drop)} m, ${Math.round(th.site.W)} m wide curtain off a table mountain, a cave behind it: fly through`, arrive: { agl: Math.max(30, Math.round(th.topY - g)), heading: Math.round(v.heading) } });
      } else S.findThunder();
      // B06: the nearest temple (near the jungle) or the showcase one
      let tref: JRef | null = null;
      if (near) {
        const p = playerAbs(ctx);
        tref = S.structures.nearestSite('temple', p.x, p.z, 6000, 25);
      }
      tref ??= S.templeShow;
      if (tref?.temple) {
        const t = tref.temple;
        const base = templeBase(t);
        const f = base.side / 2 + base.run + 110;
        const sn = Math.sin(t.yaw);
        const c = Math.cos(t.yaw);
        out.push({ id: 'jungle.temple', name: t.great ? 'The Great Temple' : 'Jungle temple', icon: '🛕', category: 'site', feature: NAME, ax: t.x + sn * f, az: t.z + c * f, ring: 1, blurb: `${t.name}: ${t.n} stepped tiers of mossy blocks: rocket it, take the golden idol`, arrive: { agl: 0.8, heading: Math.round(((Math.atan2(-sn, c) * 180) / Math.PI + 360) % 360) } });
      } else S.findTemple();
      // B06-b: the nearest research camp (near the jungle)
      if (near) {
        const p = playerAbs(ctx);
        const cref = S.structures.nearestSite('camp', p.x, p.z, 6000, 25) ?? S.campShow;
        const c = cref?.camp;
        if (c) {
          const sn = Math.sin(c.yaw), cs = Math.cos(c.yaw);
          out.push({ id: 'jungle.camp', name: 'Research camp', icon: '⛺', category: 'site', feature: NAME, ax: c.x + sn * 62, az: c.z + cs * 62, ring: 1, blurb: `${c.name}: lab hut, radio mast, tents, helipad and a fuel dump of 8 drums (chain reaction)`, arrive: { agl: 0.8, heading: Math.round(((Math.atan2(-sn, cs) * 180) / Math.PI + 360) % 360) } });
        }
      } else if (S.campShow?.camp) {
        const c = S.campShow.camp;
        const sn = Math.sin(c.yaw), cs = Math.cos(c.yaw);
        out.push({ id: 'jungle.camp', name: 'Research camp', icon: '⛺', category: 'site', feature: NAME, ax: c.x + sn * 62, az: c.z + cs * 62, ring: 1, blurb: `${c.name}: lab hut, radio mast, tents, helipad and a fuel dump of 8 drums (chain reaction)`, arrive: { agl: 0.8, heading: Math.round(((Math.atan2(-sn, cs) * 180) / Math.PI + 360) % 360) } });
      }
      if (!ref) {
        S.findShowcase();
        return out;
      }
      const a = ropeBridgeDriveIn(ref.site, 26);
      return [
        ...out,
        { id: 'jungle.ropebridge', name: 'Rope bridge', icon: '🌉', category: 'site', feature: NAME, ax: a.x, az: a.z, ring: 1, blurb: `${Math.round(ref.site.span)} m of hemp and planks over a jungle ravine: drive across, then shoot the ropes`, arrive: { agl: 0.6, heading: Math.round(a.heading) } },
      ];
    },
    { feature: NAME },
  ),
);

// ─────────────────────────────── God menu + Codex ───────────────────────────────

function ctxOf(): GameContext | null {
  return (sys as unknown as { ctx?: GameContext } | null)?.ctx ?? null;
}

for (const it of [
  { id: 'falls', label: 'Fly through Thunder Falls (Viper)', icon: '🌊', cmd: 'falls go' },
  { id: 'temple', label: 'Go to a jungle temple', icon: '🛕', cmd: 'temple go' },
  { id: 'idol', label: 'Take the golden idol (stone balls!)', icon: '🗿', cmd: 'idol' },
  { id: 'tcollapse', label: 'Collapse the temple tiers', icon: '💥', cmd: 'temple collapse' },
  { id: 'canopy', label: 'Canopy burst (parrots + falling giants)', icon: '🦜', cmd: 'canopyburst' },
  { id: 'fallstop', label: 'Drive off the top of Thunder Falls', icon: '🚗', cmd: 'falls go top' },
  { id: 'go', label: 'Drive onto a jungle rope bridge', icon: '🌉', cmd: 'ropebridge go' },
  { id: 'storm', label: 'Afternoon storm (jungle, 15:40)', icon: '⛈️', cmd: 'afternoon now' },
  { id: 'camp', label: 'Go to a research camp', icon: '⛺', cmd: 'camp go' },
  { id: 'campfuel', label: 'Blow the camp fuel dump', icon: '⛽', cmd: 'camp fuel' },
  { id: 'campmast', label: 'Topple the camp radio mast', icon: '📡', cmd: 'camp mast' },
  { id: 'liana', label: 'Drive through a low liana', icon: '🌿', cmd: 'lianas go' },
  { id: 'lsnap', label: 'Snap the lianas around you', icon: '✂️', cmd: 'lianas snap 12' },
  { id: 'cut', label: 'Cut the nearest rope bridge', icon: '✂️', cmd: 'ropebridge cut' },
  { id: 'drop', label: 'Blow the far gate of the rope bridge', icon: '💥', cmd: 'ropebridge drop' },
]) {
  registerGodItem({
    id: `jungle.ropebridge.${it.id}`,
    tab: 'world',
    section: 'Jungle',
    label: it.label,
    icon: it.icon,
    feature: NAME,
    kind: 'button',
    command: it.cmd,
    onPress: () => {
      const ctx = ctxOf();
      if (!ctx) return;
      const out = ctx.commands.exec(it.cmd);
      ctx.events.emit('toast', { text: out.split('\n')[0].slice(0, 120), ms: 2600 });
    },
  });
}

registerCodex({
  id: 'B06-rope',
  title: 'Jungle rope bridges',
  pitch: 'Drive a car across a sagging rope bridge over a jungle ravine, then shoot the ropes.',
  category: 'Biomes',
  feature: NAME,
  controls: {
    pc: 'No new keys: Tab → Teleport → Places → Rope bridge puts your car before a timber gate; drive across (under ~40 km/h it just sways and sags under you, faster the planks pop off). Shoot a rope (left mouse / J): that side lets go and the deck flips; both ropes and the halves swing down into the ravine. A rocket at a gate drops the whole span from that side. On foot (become foot) the planks bob under every step.',
    pad: 'No new buttons: GOD → Teleport → Places → Rope bridge, then FIRE at the ropes (or GOD → World → Jungle → Cut the nearest rope bridge).',
    phone: 'No new buttons: ☰ GOD → Teleport → Places → Rope bridge, then FIRE at the ropes (or ☰ GOD → World → Jungle → Cut the nearest rope bridge).',
  },
  tryIt: 'time 15:00; ropebridge go; wait 2; gas 7 0.45; wait 5; ropebridge cut; wait 6',
});

registerCodex({
  id: 'B06',
  title: 'Jungle & waterfalls',
  pitch: 'Fly through a 400 m waterfall, blast temples, cut rope bridges.',
  category: 'Biomes',
  feature: NAME,
  controls: {
    pc: 'No new keys. Tab → Teleport → Biomes → Jungle, or Places → Thunder Falls / Jungle temple / Rope bridge. In a jet, dive at Thunder Falls at ~80 m above its pool and fly THROUGH the curtain into the cave behind it, then bank out the side. Rocket a temple (left mouse / J): blocks blow out of the faces, a tier that loses a third of its blocks gives way and the tiers above slump down the stairs. Hit the golden shrine on top and 4 stone balls (60 t) roll down the stairs and through the jungle. Any blast over 20 m in the jungle bursts the canopy: a flock of parrots and a ring of falling giants.',
    pad: 'No new buttons: GOD → Teleport → Places → Thunder Falls (or GOD → World → Jungle: fly through Thunder Falls, go to a temple, take the golden idol, canopy burst), then FIRE at the temple.',
    phone: 'No new buttons: ☰ GOD → Teleport → Places → Thunder Falls (or ☰ GOD → World → Jungle → Fly through Thunder Falls / Take the golden idol), then FIRE at the temple.',
  },
  tryIt: 'time 16:00; weather clear; falls go; fly viper agl 120 speed 160 target falls in 6; wait 12',
});

registerCodex({
  id: 'B06-b',
  title: 'Jungle extras: storms, lianas, research camps, Thunder Falls on the horizon',
  pitch: 'Afternoon thunderheads, vines you can snap, a camp with a fuel dump, a 400 m waterfall visible from 30 km.',
  category: 'Biomes',
  feature: NAME,
  controls: {
    pc: 'No new keys. In the jungle the sky builds up after 14:00 (auto weather): clouds → rain → a storm by ~16:00 that holds until 18:30. Lianas hang between the canopy trees: drive, fly or punch through one fast and it snaps; blasts tear them. Thunder Falls show on the horizon up to ~36 km away: fly toward the white streak. Research camps sit in clearings: drive into the red fuel drums (or shoot them: left mouse / J) and they go off in a chain; rocket the radio mast and it topples. Tab → World → Jungle has the buttons.',
    pad: 'No new buttons: GOD → World → Jungle → Afternoon storm / Drive through a low liana / Go to a research camp / Blow the camp fuel dump, FIRE at the drums.',
    phone: 'No new buttons: ☰ GOD → World → Jungle → Afternoon storm / Drive through a low liana / Go to a research camp / Blow the camp fuel dump, FIRE at the drums.',
  },
  tryIt: 'afternoon now; wait 3; lianas go; wait 1; gas 6 0.6; wait 4',
});
