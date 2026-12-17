/**
 * B17 · Bone wastes (T4) — the live module of the def src/terrain/biomes/defs/b17-bones.ts (Codex 'B17'). North-east in
 * ring 3, a grey-orange ash desert under a dim orange sky with the bones of beasts that never existed lying across it:
 * W04 draws the skeletons far, `skeletons.ts` / `skeleton.ts` draw the near ones for real (colliders, D01, rib bells,
 * collapse chains vertebra by vertebra, ribs folding in, dust waves, crush where the bones land), `tar.ts` the tar pits
 * (bubbles, fossils, the swallow, tar fires and geysers), `plumes.ts` the ash plumes + ash slumps, and the Spine Bridge
 * (a vertebra chain with a road deck over a 1 km gorge: drivable, and it collapses into the gorge).
 * Feature `bones` = `ctx.features.bones`.
 */
import * as THREE from 'three';
import { CONFIG } from '../../config';
import { len2 } from '../../core/math';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import { registerFeature, type FeatureSystem } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerAimProvider, registerCodex, registerGodItem, registerPlace, registerTargetProvider, type PlaceDef } from '../../game/registry';
import { BRIDGE, BRIDGE_SPECIES, SPECIES, skeletonLayout, tarPitsInRect, type TarPit } from '../../terrain/bones/kit';
import { noiseFor } from '../../terrain/gen/noise';
import { BC } from './config';
import { BONE_UNIFORMS, boneMaterial } from './material';
import { SkullDerby } from './arena';
import { AshPlumes } from './plumes';
import { BoneSound } from './sound';
import { TollGates, type GateSite } from './toll';
import { WeepingFalls } from './weeping';
import { boneWarmBatch, type SkelSite } from './skeleton';
import { Skeletons } from './skeletons';
import { TarPits } from './tar';
import { lazyPlaces, type PlaceSteps } from '../structures/lazyPlaces';
import { giantRuleSitesJob, giantRules } from '../../terrain/giants/gen';

const NAME = 'bones';
const TEST = typeof location !== 'undefined' && new URLSearchParams(location.search).has('bonestest');

declare module '../../game/features' {
  interface FeatureMap {
    bones: BonesSystem;
  }
}

const _v = new THREE.Vector3();

export class BonesSystem implements FeatureSystem {
  readonly name = NAME;
  readonly skel: Skeletons;
  readonly tar: TarPits;
  readonly plumes: AshPlumes;
  /** B17-b: the S06 derby inside the Skull Arena, the Weeping Skull's falls, the bone-road toll gates, the ambience. */
  readonly derby: SkullDerby;
  readonly weep: WeepingFalls;
  readonly toll: TollGates;
  readonly sound: BoneSound;
  private offs: (() => void)[] = [];
  private nearT = 0;
  /** The bone wastes are within reach (skeletons / pits worth running). */
  near = false;
  private testT = TEST ? 0 : -1;
  private warm: THREE.BatchedMesh | null = null;

  constructor(readonly ctx: GameContext) {
    this.skel = new Skeletons(ctx);
    this.tar = new TarPits(ctx, this.skel.dust);
    this.plumes = new AshPlumes(ctx, this.skel.dust);
    this.derby = new SkullDerby(ctx, this.skel);
    this.weep = new WeepingFalls(ctx, this.skel);
    this.toll = new TollGates(ctx, this.skel.material, this.skel.dust);
    this.sound = new BoneSound(ctx, this.skel, this.weep);
    this.skel.skullArenaHook = (sk) => this.derby.owns(sk);
  }

  init(): void {
    const { ctx } = this;
    this.skel.init();
    this.plumes.init();
    this.weep.init();
    ctx.engine.scene.add(this.tar.mesh, this.tar.fossils);
    this.warm = boneWarmBatch(this.skel.material);
    ctx.engine.scene.add(this.warm);
    BONE_UNIFORMS.uBoneGlow.value = ctx.quality.level === 'low' ? 0 : BC.glow;
    const ev = ctx.events;
    this.offs.push(
      ev.on('blast', (e) => {
        if (!this.near) return;
        if (e.source === 'bones.collapse') return;
        if (!this.tar.onBlast(e.position, e.tier)) this.plumes.onBlast(e.position, e.tier);
        this.toll.onBlast(e.position, e.tier);
      }),
      // the Weeping Skull sobs at any hit near it (bullets, blasts, crashes: every D01 hit)
      ev.on('damage.hit', (e) => {
        if (this.near && this.weep.falls.length) this.weep.onHit(e.input.position, e.input.radius || 0);
      }),
      // a car blowing up in a pit (the legacy event: not every explosion goes through F01) sets the tar alight
      ev.on('explosion', (e) => {
        if (this.near) this.tar.onBlast(e.position, e.radius > 30 ? 'huge' : 'medium');
      }),
      ev.on('impact', (e) => {
        if (this.near && e.other?.data) this.skel.onImpact(e.other.data, e.other.id, e.speed, e.position);
      }),
      ev.on('planeImpact', (e) => {
        if (this.near && !e.replay) this.skel.onPlaneImpact(e.position, Math.max(e.normalSpeed, e.velocity.length() * 0.6));
      }),
      ev.on('damage.restored', (e) => {
        if (e.near) return;
        this.skel.restoreAll();
        this.toll.restore();
      }),
      ev.on('originShift', (e) => {
        this.tar.rewrite();
        this.weep.shift(e.delta.x, e.delta.z);
      }),
      ev.on('qualityChanged', () => {
        BONE_UNIFORMS.uBoneGlow.value = ctx.quality.level === 'low' ? 0 : BC.glow;
      }),
    );
  }

  warmup(): void {
    const m = boneMaterial(this.ctx);
    warmMaterials(this.ctx, [{ material: m, instanced: true, geometry: this.tar.fossils.geometry }, { material: this.tar.mesh.material as THREE.Material, instanced: true, geometry: this.tar.mesh.geometry }]);
  }

  update(dt: number): void {
    const ctx = this.ctx;
    const realDt = ctx.engine.realDt ?? dt;
    const o = ctx.origin.offset;
    BONE_UNIFORMS.uBoneOrigin.value.set(o.x, o.z);
    if ((this.nearT -= realDt) <= 0) {
      this.nearT = 1;
      let w = 0;
      try {
        w = ctx.terrain?.biomeWeightNear?.('bones', 9000) ?? 0;
      } catch {
        w = 0;
      }
      this.near = w > 0 || this.skel.near.size > 0;
    }
    const suspended = !!(ctx.terrain as unknown as { suspended?: boolean } | undefined)?.suspended;
    if (this.near && !suspended) this.skel.update(dt, realDt);
    else this.skel.dust.update(dt);
    this.tar.update(dt, realDt, this.near && !suspended);
    this.plumes.update(dt);
    this.derby.update(realDt);
    this.weep.update(dt, realDt, this.near && !suspended);
    this.toll.update(dt, realDt, this.near && !suspended);
    // ?bonestest: the chain after autostart (the one smoke run)
    if (this.testT >= 0 && ctx.game.state === 'driving' && (this.testT += realDt) > 1.5) {
      this.testT = -1;
      console.warn('[bones] bonestest:', ctx.commands.run('time 17:30; biome go bones agl 900; wait 6; ribs go air; wait 8; skeleton collapse nearest; wait 14; bones status'));
    }
  }

  /** Every frame in every state: the ambience (fades out in pause / garage). */
  uiUpdate(realDt: number): void {
    const st = this.ctx.game.state;
    this.sound.tick(realDt, st === 'driving' || st === 'title' || st === 'menu', this.near);
  }

  status(): Record<string, unknown> {
    return {
      inWastes: this.near,
      skeletons: this.skel.list(),
      ...this.skel.stats,
      tar: { ...this.tar.stats },
      plumes: { ...this.plumes.stats, far: { ...this.plumes.far.stats } },
      dust: this.skel.dust.count,
      skullDerby: { ...this.derby.stats },
      weeping: { ...this.weep.stats },
      toll: { ...this.toll.stats },
      sound: { ...this.sound.stats },
    };
  }

  dispose(): void {
    for (const f of this.offs) f();
    this.offs.length = 0;
    this.sound.dispose();
    this.toll.dispose();
    this.derby.dispose();
    this.weep.dispose();
    this.plumes.dispose();
    this.skel.dispose();
    this.tar.dispose();
    if (this.warm) {
      this.warm.removeFromParent();
      this.warm.dispose();
      this.warm = null;
    }
  }
}

let sys: BonesSystem | null = null;
registerFeature({ name: NAME, ids: ['B17'], slot: 'postVehicle', order: 6, create: (ctx) => (sys = new BonesSystem(ctx)) });

// ─────────────────────────────── helpers ───────────────────────────────

function focusAbs(ctx: GameContext): { x: number; y: number; z: number } {
  const f = ctx.control?.active?.focus ?? ctx.engine.camera.position;
  return { x: f.x + ctx.origin.offset.x, y: f.y, z: f.z + ctx.origin.offset.z };
}

const deg = (dx: number, dz: number) => (((Math.atan2(dx, -dz) * 180) / Math.PI) % 360 + 360) % 360;

function say(ctx: GameContext, text: string): void {
  ctx.events.emit('toast', { text: text.startsWith('error: ') ? text.slice(7) : text });
}

function numAfter(w: string[], key: string): number {
  const i = w.indexOf(key);
  const v = i >= 0 ? parseFloat(w[i + 1] ?? '') : NaN;
  return Number.isFinite(v) ? v : NaN;
}

function vehicleOf(w: string[]): string {
  if (w.includes('car')) return ' as car';
  if (w.includes('truck') || w.includes('monster')) return '';
  if (w.includes('jumbo')) return ' as plane.jumbo';
  if (w.includes('wraith') || w.includes('jet')) return ' as plane.wraith';
  if (w.includes('viper')) return ' as plane.viper';
  return '';
}

/** Teleport to an ABSOLUTE point (air: agl + heading [+ speed]; ground: alt ground). */
function go(ctx: GameContext, x: number, z: number, heading: number, w: string[], defAgl: number, ground: boolean): string {
  const agl = numAfter(w, 'agl');
  const speed = numAfter(w, 'speed');
  const as = vehicleOf(w);
  const spd = Number.isFinite(speed) ? speed : as.includes('plane') && !ground ? 180 : 0;
  return ctx.commands.exec(`teleport at ${Math.round(x)} ${Math.round(z)} ${ground ? 'alt ground' : `agl ${Math.round(Number.isFinite(agl) ? agl : defAgl)}`} heading ${Math.round(heading)}${spd > 0 ? ` speed ${Math.round(spd)}` : ''}${as}`);
}

/** Model point → ABSOLUTE (x, y, z) of a site. */
function siteAbs(s: SkelSite, p: readonly number[], out: THREE.Vector3): THREE.Vector3 {
  const c = Math.cos(s.yaw);
  const sn = Math.sin(s.yaw);
  const k = s.scale;
  return out.set(s.ax + (p[0] * c + p[2] * sn) * k, s.ay + p[1] * k, s.az + (-p[0] * sn + p[2] * c) * k);
}

/**
 * Skeleton sites for a command: around the player first, else around the nearest bone wastes (W02 site; W04 computes
 * that block on the main thread once).
 */
function findSites(ctx: GameContext): SkelSite[] {
  const s = sys;
  if (!s) return [];
  const p = focusAbs(ctx);
  let list = s.skel.sitesAround(p.x, p.z, 12000);
  if (list.some((q) => q.species !== BRIDGE_SPECIES)) return list;
  const site = ctx.terrain?.findBiome?.('bones', p.x, p.z);
  if (!site) return list;
  try {
    ctx.terrain?.giants?.ensureAround(site.ax, site.az);
  } catch {
    /* optional */
  }
  list = s.skel.sitesAround(site.ax, site.az, 9000);
  return list;
}

function pick(list: SkelSite[], species: number, tallest: boolean, from: { x: number; z: number }): SkelSite | null {
  let best: SkelSite | null = null;
  let bv = -Infinity;
  for (const q of list) {
    if (species >= 0 && q.species !== species) continue;
    if (species < 0 && q.species === BRIDGE_SPECIES) continue;
    const v = tallest ? q.scale * 1e6 - len2(q.ax - from.x, q.az - from.z) : -len2(q.ax - from.x, q.az - from.z);
    if (v > bv) {
      bv = v;
      best = q;
    }
  }
  return best;
}

function speciesWord(w: string[]): number {
  for (let i = 0; i < SPECIES.length; i++) if (w.includes(SPECIES[i])) return i;
  if (w.includes('serpent')) return 0;
  if (w.includes('beast') || w.includes('quadruped') || w.includes('cathedral')) return 1;
  if (w.includes('wing') || w.includes('bird')) return 2;
  return -1;
}

// ─────────────────────────────── views ───────────────────────────────

interface View {
  x: number;
  z: number;
  heading: number;
  agl: number;
  name: string;
  site: SkelSite;
}

/** Inside a rib cage: 2.6 km out along the cage line (air) or in the middle on the ground. */
function cageView(ctx: GameContext, w: string[], sites?: SkelSite[], from?: { x: number; z: number }): View | null {
  const p = from ?? focusAbs(ctx);
  const sp = speciesWord(w);
  const all = sites ?? findSites(ctx);
  const s = pick(all, sp >= 0 ? sp : 1, true, p) ?? pick(all, -1, true, p);
  if (!s) return null;
  const L = skeletonLayout(s.species);
  const a = siteAbs(s, L.flyA, new THREE.Vector3());
  const b = siteAbs(s, L.flyB, new THREE.Vector3());
  const dx = b.x - a.x;
  const dz = b.z - a.z;
  const l = Math.max(1, Math.sqrt(dx * dx + dz * dz));
  const air = w.includes('air') || w.some((x) => x === 'viper' || x === 'jet' || x === 'wraith' || x === 'jumbo');
  const back = air ? 2600 : 0;
  const x = air ? a.x - (dx / l) * back : (a.x + b.x) / 2;
  const z = air ? a.z - (dz / l) * back : (a.z + b.z) / 2;
  return { x, z, heading: deg(dx, dz), agl: Math.round(Math.max(120, L.flyA[1] * s.scale * 0.9)), name: s.species === 1 ? 'the Rib Cathedral' : `a ${L.name}'s rib cage`, site: s };
}

/** The Titanbeast skull arena: on the ground behind the skull, facing its open back. */
function skullView(ctx: GameContext, sites?: SkelSite[], from?: { x: number; z: number }): View | null {
  const p = from ?? focusAbs(ctx);
  const s = pick(sites ?? findSites(ctx), 1, false, p);
  if (!s) return null;
  const L = skeletonLayout(1);
  const sk = L.bones[L.skull];
  const c = siteAbs(s, sk.pts, new THREE.Vector3());
  const f = siteAbs(s, [sk.pts[3], sk.pts[4], sk.pts[5]], new THREE.Vector3());
  const dx = f.x - c.x;
  const dz = f.z - c.z;
  const l = Math.max(1e-6, Math.sqrt(dx * dx + dz * dz));
  const back = (sk.dims?.[0] ?? 450) * s.scale * 0.85;
  const x = c.x - (dx / l) * back;
  const z = c.z - (dz / l) * back;
  return { x, z, heading: deg(dx, dz), agl: 60, name: 'the Skull Arena', site: s };
}

/** The Weeping Skull (a Leviathan skull): beside its snout, looking at the falls from an eye socket. */
function weepView(ctx: GameContext, w: string[], sites?: SkelSite[], from?: { x: number; z: number }): View | null {
  const p = from ?? focusAbs(ctx);
  const s = pick(sites ?? findSites(ctx), 0, false, p);
  if (!s) return null;
  const L = skeletonLayout(0);
  const sk = L.bones[L.skull];
  const c = siteAbs(s, sk.pts, new THREE.Vector3());
  const f = siteAbs(s, [sk.pts[3], sk.pts[4], sk.pts[5]], new THREE.Vector3());
  let dx = f.x - c.x;
  let dz = f.z - c.z;
  const l = Math.max(1e-6, Math.sqrt(dx * dx + dz * dz));
  dx /= l;
  dz /= l;
  const air = w.includes('air');
  const R = (sk.dims?.[0] ?? 270) * s.scale * (air ? 2.2 : 1.25);
  // 48° off the snout toward the +Z eye (the side the socket looks)
  const ox = dx * 0.67 - dz * 0.74;
  const oz = dz * 0.67 + dx * 0.74;
  const x = c.x + ox * R;
  const z = c.z + oz * R;
  return { x, z, heading: deg(c.x - x, c.z - z), agl: air ? 90 : 3, name: 'the Weeping Skull', site: s };
}

/** The Spine Bridge: on the pad before the deck (car) or 2 km out (air). */
function bridgeView(ctx: GameContext, w: string[], sites?: SkelSite[], from?: { x: number; z: number }): View | null {
  const p = from ?? focusAbs(ctx);
  let s = pick(sites ?? findSites(ctx), BRIDGE_SPECIES, false, p);
  if (!s) {
    // search the bridge lattice around the bone wastes
    const site = ctx.terrain?.findBiome?.('bones', p.x, p.z);
    if (site && sys) s = pick(sys.skel.sitesAround(site.ax, site.az, 30000), BRIDGE_SPECIES, false, { x: site.ax, z: site.az });
  }
  if (!s) return null;
  const ux = Math.cos(s.yaw);
  const uz = -Math.sin(s.yaw);
  const air = w.includes('air') || w.some((x) => x === 'viper' || x === 'jet' || x === 'wraith' || x === 'jumbo');
  const back = air ? BRIDGE.half + 2000 : BRIDGE.half + 70;
  return { x: s.ax - ux * back, z: s.az - uz * back, heading: deg(ux, uz), agl: 120, name: 'the Spine Bridge', site: s };
}

/** The nearest tar pit (around you, else around the bone wastes). */
function tarView(ctx: GameContext): { x: number; z: number; heading: number; pit: TarPit } | null {
  const p = focusAbs(ctx);
  const seed = CONFIG.game.seed;
  const n = noiseFor(seed);
  const tryAt = (ax: number, az: number): TarPit | null => {
    for (const R of [800, 2500, 6000]) {
      const list: TarPit[] = [];
      tarPitsInRect(seed, n, ax - R, az - R, ax + R, az + R, list);
      let best: TarPit | null = null;
      let bd = Infinity;
      for (const t of list) {
        const d = len2(t.ax - ax, t.az - az);
        if (d < bd) {
          bd = d;
          best = t;
        }
      }
      if (best) return best;
    }
    return null;
  };
  let pit = (ctx.terrain?.biomeDefAt?.(p.x - ctx.origin.offset.x, p.z - ctx.origin.offset.z)?.key === 'bones' ? tryAt(p.x, p.z) : null) ?? null;
  if (!pit) {
    const site = ctx.terrain?.findBiome?.('bones', p.x, p.z);
    if (site) pit = tryAt(site.ax, site.az);
  }
  if (!pit) return null;
  const d = pit.r + 45;
  return { x: pit.ax - d * 0.7, z: pit.az + d * 0.7, heading: deg(0.7, -0.7), pit };
}

// ─────────────────────────────── commands ───────────────────────────────

const DOC_BONES = 'bones [status | go [air] | collapse [nearest] | tar [go|ignite|erupt] | plume | weep [air|sob] | toll [go|smash] | derby | restore] — B17 Bone wastes';

function bonesCommand(args: string[], ctx: GameContext): string {
  const s = sys;
  if (!s) return 'error: the bone wastes are not running';
  const sub = args[0] ?? 'status';
  const w = args.slice(1);
  if (sub === 'status' || sub === 'info') return JSON.stringify(s.status());
  if (sub === 'go' || sub === 'goto') {
    const p = focusAbs(ctx);
    const site = ctx.terrain?.findBiome?.('bones', p.x, p.z);
    if (!site) return 'error: no bone wastes within reach (biome go bones)';
    const rep = go(ctx, site.ax, site.az, 60, w, 900, w.includes('ground') || w.includes('car'));
    if (rep.startsWith('error')) return rep;
    return `💀 the bone wastes · ${Math.round(len2(site.ax - p.x, site.az - p.z) / 1000)} km away · ${rep}`;
  }
  if (sub === 'collapse') return s.skel.collapseNearest();
  if (sub === 'tar' || sub === 'tarpit') return tarCommand(w, ctx);
  if (sub === 'ribs' || sub === 'cage' || sub === 'cathedral') return ribsCommand(w[0] === 'go' ? w.slice(1) : w, ctx);
  if (sub === 'spine' || sub === 'bridge') return spineCommand(w[0] === 'go' ? w.slice(1) : w, ctx);
  if (sub === 'skull' || sub === 'arena' || sub === 'derby') return skullCommand(w, ctx);
  if (sub === 'weep' || sub === 'weeping' || sub === 'tears' || sub === 'waterfall') return weepCommand(w, ctx);
  if (sub === 'toll' || sub === 'tollgate' || sub === 'gate') return tollCommand(w, ctx);
  if (sub === 'plume') {
    const f = ctx.control?.active?.focus ?? ctx.engine.camera.position;
    _v.set(f.x + 80, f.y, f.z);
    try {
      _v.y = ctx.world.groundHeightAt(_v.x, _v.z) + 2;
    } catch {
      /* keep */
    }
    ctx.fx.blast?.({ position: _v.clone(), tier: 'huge', style: 'ash', source: 'bones.plume' });
    return '🌋 a huge blast 80 m east of you: on the ash dunes it throws a plume 450 m high that hangs for minutes';
  }
  if (sub === 'restore') {
    s.skel.restoreAll();
    s.toll.restore();
    return '💀 every skeleton near you stands again';
  }
  if (sub === 'list') return JSON.stringify(s.skel.list());
  return `error: bones ${sub}? (${DOC_BONES})`;
}

function ribsCommand(w: string[], ctx: GameContext): string {
  const v = cageView(ctx, w);
  if (!v) return 'error: no skeleton found near the bone wastes (biome go bones first)';
  const air = w.includes('air') || w.some((x) => x === 'viper' || x === 'jet' || x === 'wraith' || x === 'jumbo');
  const rep = go(ctx, v.x, v.z, v.heading, w, v.agl, !air);
  if (rep.startsWith('error')) return rep;
  const H = Math.round(skeletonLayout(v.site.species).height * v.site.scale);
  return `🦴 ${v.name}: ${H} m of ribs ${air ? '2.6 km ahead — fly through, slalom rib to rib, out where the spine broke' : 'arching over you'} (skeleton collapse nearest)`;
}

function spineCommand(w: string[], ctx: GameContext): string {
  const v = bridgeView(ctx, w);
  if (!v) return 'error: no Spine Bridge found near the bone wastes';
  const air = w.includes('air') || w.some((x) => x === 'viper' || x === 'jet' || x === 'wraith' || x === 'jumbo');
  const rep = go(ctx, v.x, v.z, v.heading, w, v.agl, !air);
  if (rep.startsWith('error')) return rep;
  return `🌉 the Spine Bridge: a vertebra chain over a 1 km gorge with the road on top · ${air ? 'ahead of you' : 'drive across'} (skeleton collapse nearest: it falls into the gorge joint by joint)`;
}

function skullCommand(w: string[], ctx: GameContext): string {
  const v = skullView(ctx);
  if (!v) return 'error: no Titanbeast skull near the bone wastes';
  const air = w.includes('air');
  const rep = go(ctx, v.x, v.z, v.heading, w, v.agl, !air);
  if (rep.startsWith('error')) return rep;
  const d = sys?.derby.nearest();
  return `💀 the Skull Arena: a ${Math.round(450 * v.site.scale)} m skull, open at the back${d || ctx.features.arenas ? ' with a demolition derby inside (ten cars ramming nonstop, bleachers of fans)' : ''} — drive in, ram the eye sockets out`;
}

function weepCommand(w: string[], ctx: GameContext): string {
  const s = sys;
  if (!s) return 'error: the bone wastes are not running';
  if (w[0] === 'sob' || w[0] === 'surge') {
    const f = s.weep.nearestFall();
    if (!f) return 'error: no Weeping Skull near you (bones weep first)';
    s.weep.onHit(f.p, 0);
    return '😭 the Weeping Skull sobs: both eyes gush';
  }
  const v = weepView(ctx, w);
  if (!v) return 'error: no Leviathan skull near the bone wastes (biome go bones first)';
  const air = w.includes('air');
  const rep = go(ctx, v.x, v.z, v.heading, w, v.agl, !air);
  if (rep.startsWith('error')) return rep;
  return `😢 the Weeping Skull: water pours from both eye sockets of a ${Math.round(270 * v.site.scale)} m serpent skull · fly through the falls · shoot near it and it sobs (bones weep sob)`;
}

/** The nearest toll gate (ABSOLUTE) around you, else around the bone wastes. */
function findGate(ctx: GameContext, sync = true): GateSite | null {
  const s = sys;
  if (!s) return null;
  const p = focusAbs(ctx);
  const known = s.toll.known(p.x, p.z, 8000)[0] ?? null;
  if (known || !sync) return known;
  const near = s.toll.findNear(p.x, p.z, 2);
  if (near) return near;
  const site = ctx.terrain?.findBiome?.('bones', p.x, p.z);
  return site ? s.toll.findNear(site.ax, site.az, 2) : null;
}

function tollCommand(w: string[], ctx: GameContext): string {
  const g = findGate(ctx);
  if (!g) return 'error: no bone-road toll gate found (no road crosses the bone wastes near here)';
  const smash = w.includes('smash') || w.includes('fast') || w.includes('crash');
  const back = smash ? 180 : 90;
  const fx = Math.sin(g.yaw);
  const fz = Math.cos(g.yaw);
  // approach from whichever end is nearer to you (both ways are tolled)
  const p = focusAbs(ctx);
  const sgn = (p.x - g.ax) * fx + (p.z - g.az) * fz > 0 ? 1 : -1;
  const x = g.ax + fx * back * sgn;
  const z = g.az + fz * back * sgn;
  const as = vehicleOf(w) || ' as car';
  const rep = ctx.commands.exec(`teleport at ${Math.round(x)} ${Math.round(z)} alt ground heading ${Math.round(deg(-fx * sgn, -fz * sgn))}${smash ? ' speed 34' : ''}${as}`);
  if (rep.startsWith('error')) return rep;
  return smash ? '💀 the bone-road toll gate dead ahead at 120 km/h: do not pay' : '🦴 the bone-road toll gate ahead: roll up slowly and it lifts · hit it fast and the femur boom shatters (tollgate smash)';
}

function tarCommand(w: string[], ctx: GameContext): string {
  const s = sys;
  if (!s) return 'error: the bone wastes are not running';
  const sub = w[0] ?? 'go';
  if (sub === 'ignite' || sub === 'erupt' || sub === 'fire') {
    const f = ctx.control?.active?.focus ?? ctx.engine.camera.position;
    const p = s.tar.nearest(f.x, f.z);
    if (!p) return 'error: no tar pit near you (tarpit go first)';
    s.tar.ignite(p, sub === 'erupt');
    return sub === 'erupt' ? '🔥 the tar pit erupts: a geyser of burning tar' : '🔥 the tar pit is burning';
  }
  const v = tarView(ctx);
  if (!v) return 'error: no tar pit found (they lie in the cracked pans of the bone wastes)';
  const rep = go(ctx, v.x, v.z, v.heading, w, 40, !w.includes('air'));
  if (rep.startsWith('error')) return rep;
  return `🕳️ a tar pit ${Math.round(v.pit.r * 2)} m across, ahead of you: stop in it and it keeps you · drop a tanker in and it erupts`;
}

function skeletonCommand(args: string[], ctx: GameContext): string {
  const s = sys;
  if (!s) return 'error: the bone wastes are not running';
  const sub = args[0] ?? 'list';
  const w = args.slice(1);
  if (sub === 'collapse' || sub === 'fall' || sub === 'slump') return s.skel.collapseNearest();
  if (sub === 'list' || sub === 'status') {
    const p = focusAbs(ctx);
    const list = findSites(ctx).map((q) => `${q.name} ${q.key} · ${Math.round(len2(q.ax - p.x, q.az - p.z))} m · ${q.species === BRIDGE_SPECIES ? 'bridge' : `${Math.round(skeletonLayout(q.species).height * q.scale)} m tall`}`);
    return list.length ? list.join('\n') : 'no skeletons near (biome go bones)';
  }
  if (sub === 'go' || sub === 'goto') {
    const v = cageView(ctx, w.length ? w : ['air']);
    if (!v) return 'error: no skeleton found';
    const rep = go(ctx, v.x, v.z, v.heading, w, v.agl, w.includes('ground') || w.includes('car'));
    return rep.startsWith('error') ? rep : `🦴 ${v.name}`;
  }
  return 'error: skeleton [collapse [nearest] | list | go [leviathan|titanbeast|skywing] [ground]]';
}

registerAgentCommand('bones', (a, _r, ctx) => bonesCommand(a, ctx), DOC_BONES, { feature: NAME });
registerAgentCommand('ribs', (a, _r, ctx) => ribsCommand(a[0] === 'go' ? a.slice(1) : a, ctx), 'ribs go [air] [agl N] [viper|car] — fly / stand inside the tallest rib cage near you (the Rib Cathedral)', { feature: NAME });
registerAgentCommand('spine', (a, _r, ctx) => spineCommand(a[0] === 'go' ? a.slice(1) : a, ctx), 'spine go [car|air] — the Spine Bridge: drive across a vertebra chain over a 1 km gorge', { feature: NAME });
registerAgentCommand('skeleton', (a, _r, ctx) => skeletonCommand(a, ctx), 'skeleton collapse [nearest] | list | go [leviathan|titanbeast|skywing] — B17 giant skeletons', { feature: NAME, aliases: ['skeletons'] });
registerAgentCommand('tollgate', (a, _r, ctx) => tollCommand(a[0] === 'go' ? a.slice(1) : a, ctx), 'tollgate [go | smash] [car|truck] — the bone-road toll gate: roll up slowly and it lifts, hit it fast and the boom shatters', { feature: NAME });
registerAgentCommand('weepingskull', (a, _r, ctx) => weepCommand(a[0] === 'go' ? a.slice(1) : a, ctx), 'weepingskull [go [air] | sob] — the Weeping Skull: waterfalls from both eye sockets of a serpent skull', { feature: NAME });
registerAgentCommand('tarpit', (a, _r, ctx) => tarCommand(a, ctx), 'tarpit [go | ignite | erupt] — the nearest tar pit of the bone wastes', { feature: NAME });

registerAgentState('bones', () => (sys ? { near: sys.near, skeletons: sys.skel.stats.near, chains: sys.skel.stats.chains, fallen: sys.skel.stats.fallen, pits: sys.tar.stats.pits, plumes: sys.plumes.stats.plumes, falls: sys.weep.stats.falls, derbies: sys.derby.stats.bowls, tollGates: sys.toll.built.size, tollSmashed: sys.toll.stats.smashed } : null));

// ─────────────────────────────── places, targets, aim ───────────────────────────────

// ASK-T1-mxr31e5j: answered from the cache; a new region is searched in ctx.tasks steps after the arrival (lazyPlaces)
function* bonesPlaceSteps(ctx: GameContext, ax: number, az: number): PlaceSteps {
  const S = sys;
  if (!S) return [];
  const from = { x: ax, z: az };
  let sites = S.skel.sitesAround(ax, az, 12000);
  yield;
  if (!sites.some((q) => q.species !== BRIDGE_SPECIES)) {
    const site = ctx.terrain?.findBiome?.('bones', ax, az);
    yield;
    if (site) {
      // ASK-T1-mxr54ybz: only the bones.* W04 rules, one cell per step (giants.ensureAround = every rule, 842 ms)
      const recs: Float64Array[] = [];
      yield* giantRuleSitesJob((R) => R.model.startsWith('bones.'), site.ax, site.az, 9000, CONFIG.game.seed, recs);
      sites = S.skel.sitesFromRecords(recs, giantRules(), site.ax, site.az, 9000);
      yield;
    }
  }
  const list: PlaceDef[] = [];
  try {
    const c = cageView(ctx, ['air'], sites, from);
    if (c) list.push({ id: 'bones.cathedral', name: 'Bone wastes · The Rib Cathedral', icon: '🦴', category: 'biome', feature: NAME, ax: c.x, az: c.z, ring: 3, blurb: 'The tallest rib cage of the bone wastes, a kilometre of bleached ribs under an orange sky: fly through it.', arrive: { agl: c.agl, speed: 0, heading: c.heading } });
    const k = skullView(ctx, sites, from);
    if (k) list.push({ id: 'bones.skullArena', name: 'Bone wastes · Skull Arena', icon: '💀', category: 'biome', feature: NAME, ax: k.x, az: k.z, ring: 3, blurb: 'A skull the size of a stadium, half sunk in the ash: drive in through its back, ram the eye sockets out.', arrive: { agl: 4, speed: 0, heading: k.heading } });
    const wv = weepView(ctx, [], sites, from);
    if (wv) list.push({ id: 'bones.weepingSkull', name: 'Bone wastes · The Weeping Skull', icon: '😢', category: 'biome', feature: NAME, ax: wv.x, az: wv.z, ring: 3, blurb: 'A serpent skull half sunk in the ash, water pouring from both eye sockets into a pale pool. Shoot near it and it sobs.', arrive: { agl: 3, speed: 0, heading: wv.heading } });
    const tg = findGate(ctx, false);
    if (tg) {
      const fx = Math.sin(tg.yaw);
      const fz = Math.cos(tg.yaw);
      list.push({ id: 'bones.tollGate', name: 'Bone wastes · The Bone-road toll gate', icon: '🦷', category: 'biome', feature: NAME, ax: tg.ax - fx * 90, az: tg.az - fz * 90, ring: 3, blurb: 'Tusks crossed over the road, a skull booth and a femur boom: pay a tooth, or hit it at full speed.', arrive: { agl: 3, speed: 0, heading: deg(fx, fz) } });
    }
  } catch {
    /* no terrain yet */
  }
  yield;
  try {
    // its own fallback (findBiome + the 30 km bridge lattice) when no bridge is among the sites: one step
    const b = bridgeView(ctx, [], sites, from);
    if (b) list.push({ id: 'bones.spineBridge', name: 'Bone wastes · The Spine Bridge', icon: '🌉', category: 'biome', feature: NAME, ax: b.x, az: b.z, ring: 3, blurb: 'A road laid over a vertebra chain across a 1 km gorge. Drive it. Then bring it down.', arrive: { agl: 4, speed: 0, heading: b.heading } });
  } catch {
    /* no terrain yet */
  }
  return list;
}
registerPlace(lazyPlaces({ feature: NAME, reuse: 10000, ready: (ctx) => !!sys && !!ctx.terrain?.findBiome, steps: bonesPlaceSteps }));

const CAGE_WORDS = new Set(['ribs', 'rib', 'cage', 'ribcage', 'cathedral', 'skeleton', 'bones']);
registerTargetProvider((words, ctx) => {
  if (!sys || !words.length) return null;
  const w0 = words[0];
  if (CAGE_WORDS.has(w0) || (w0 === 'rib' && words[1] === 'cage')) {
    const v = cageView(ctx, ['air']);
    if (!v) return null;
    const L = skeletonLayout(v.site.species);
    const a = siteAbs(v.site, L.flyA, _v);
    const ax = a.x;
    const az = a.z;
    const b = siteAbs(v.site, L.flyB, _v);
    return { x: (ax + b.x) / 2, z: (az + b.z) / 2, name: v.name };
  }
  if (w0 === 'skull' || w0 === 'arena') {
    const v = skullView(ctx);
    return v ? { x: v.x, z: v.z, name: v.name } : null;
  }
  if ((w0 === 'spine' && words[1] === 'bridge') || w0 === 'spinebridge') {
    const v = bridgeView(ctx, []);
    return v ? { x: v.site.ax, z: v.site.az, name: v.name } : null;
  }
  if (w0 === 'weeping' || w0 === 'tears' || w0 === 'waterfall') {
    const v = weepView(ctx, []);
    if (!v) return null;
    const L = skeletonLayout(0);
    const c = siteAbs(v.site, L.bones[L.skull].pts, _v);
    return { x: c.x, z: c.z, name: v.name };
  }
  if (w0 === 'toll' || w0 === 'tollgate') {
    const g = findGate(ctx);
    return g ? { x: g.ax, z: g.az, name: 'the bone-road toll gate' } : null;
  }
  if (w0 === 'tar' || w0 === 'tarpit') {
    const v = tarView(ctx);
    return v ? { x: v.pit.ax, z: v.pit.az, name: 'a tar pit' } : null;
  }
  return null;
}, NAME);

registerAimProvider((ax, az) => {
  // a homing plane aimed at a rib cage flies through it at 45 % of its height
  if (!sys || !sys.near) return null;
  for (const sk of sys.skel.near.values()) {
    if (!sk.ready || sk.bridge) continue;
    const s = sk.site;
    if (len2(s.ax - ax, s.az - az) > 1600 * s.scale) continue;
    return s.ay + skeletonLayout(s.species).flyA[1] * s.scale * 0.9;
  }
  return null;
}, NAME);

// ─────────────────────────────── god menu, Codex ───────────────────────────────

const GOD: { id: string; label: string; icon: string; command: string }[] = [
  { id: 'bones.collapse', label: 'Collapse the nearest skeleton', icon: '💀', command: 'skeleton collapse nearest' },
  { id: 'bones.ribs', label: 'Fly into the Rib Cathedral', icon: '🦴', command: 'ribs go air viper speed 190' },
  { id: 'bones.spine', label: 'Drive the Spine Bridge', icon: '🌉', command: 'spine go car' },
  { id: 'bones.tar', label: 'Tar pit eruption', icon: '🕳️', command: 'tarpit erupt' },
  { id: 'bones.weep', label: 'The Weeping Skull', icon: '😢', command: 'weepingskull go' },
  { id: 'bones.toll', label: 'Crash the bone toll gate', icon: '🦷', command: 'tollgate smash' },
  { id: 'bones.derby', label: 'Derby in the Skull Arena', icon: '💥', command: 'bones derby' },
];
for (const g of GOD) {
  registerGodItem({
    id: g.id,
    tab: 'chaos',
    section: 'Bone wastes',
    label: g.label,
    icon: g.icon,
    feature: NAME,
    kind: 'button',
    command: g.command,
    onPress: () => {
      const ctx = sys?.ctx;
      if (ctx) say(ctx, ctx.commands.exec(g.command));
    },
  });
}

registerCodex({
  id: 'B17',
  title: 'Bone wastes',
  pitch:
    'Rib cages 1 km tall under an orange sky: slalom them, ring them, bring them down. North-east in the fantasy ring a grey-orange desert of ash dunes and cracked pans holds the bones of beasts that never existed: serpent spines kilometres long arching over the dunes like broken bridges, collapsed titans whose rib cages rise a kilometre into the haze on femur pillars, skulls the size of stadiums, wings spread three kilometres wide. Every rib you clip or shoot rings a deep bell (the longer the rib, the lower the note). Shatter enough ribs, or break a vertebra, and the skeleton slumps: the spine collapses joint by joint in a rolling chain, ribs folding in, a wave of ash rising behind. Tar pits swallow anything that stops in them (drop a tanker in and it erupts), blasts on the dunes throw ash plumes 300–600 m high that stand on the horizon for minutes, and the Spine Bridge carries a road over a 1 km gorge on a chain of vertebrae: drive it, then drop it into the gorge. The Weeping Skull pours water from both eye sockets (shoot near it and it sobs), the Skull Arena hosts a nonstop demolition derby inside a titan’s skull, and the bone road has a toll gate of crossed tusks: pay a tooth by rolling up slowly, or hit the femur boom at full speed. The wind moans through the ribs and whistles as you pass them. At night the bones and the tears glow a cold mineral green.',
  category: 'World',
  feature: NAME,
  controls: {
    pc: 'No new keys. Tab → Teleport → Biomes → Bone wastes, or Places → The Rib Cathedral / Skull Arena / Spine Bridge / Weeping Skull / Bone-road toll gate. Shoot or ram the ribs; Tab → Chaos → Bone wastes → Collapse the nearest skeleton, Crash the bone toll gate, Derby in the Skull Arena.',
    pad: 'GOD → Teleport → Places → The Rib Cathedral · GOD → Chaos → Bone wastes (collapse, Spine Bridge, tar pit eruption).',
    phone: '☰ GOD → Teleport → Places → The Rib Cathedral · ☰ → Chaos → Bone wastes.',
  },
  tryIt: 'time 18:30; ribs go air viper speed 190; wait 3; skeleton collapse nearest',
});
