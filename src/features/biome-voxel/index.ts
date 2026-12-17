/**
 * B22 · Voxel lands (T4) — the live module of the def src/terrain/biomes/defs/b22-voxel.ts (Codex 'B22'). The terrain
 * side (4 m quantised columns, the cube mesher, the block seams in the ground shader, Stair Mountains) lives in
 * src/terrain/gen/{voxel,voxelTile}.ts + the def; this module makes the land break into cubes: every `voxel` blast
 * (the biome's explosion style, `blast.voxel` anywhere, `cuberain`) throws bevelled cubes that tumble, bounce down the
 * terraces and STAY where they land (`cubes.ts`), cuts a stepped W06 crater, and big blasts rain cubes onto piles that
 * grow into drivable cube mountains. Feature `voxel` = `ctx.features.voxel`.
 */
import { lazyPlaces, type PlaceSteps } from '../structures/lazyPlaces';
import * as THREE from 'three';
import { CONFIG } from '../../config';
import { G, groups } from '../../core/Physics';
import { len2 } from '../../core/math';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import { registerFeature, type FeatureSystem } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerAimProvider, registerCodex, registerGodItem, registerPlace, registerTargetProvider, type PlaceDef } from '../../game/registry';
import { lakesInRect, type Lake } from '../../terrain/gen/height';
import { STAIR, stairsInRect, type StairSite, type TowerSite } from '../../terrain/gen/voxel';
import { VC } from './config';
import { CUBE_PAL, CubeSystem } from './cubes';
import { VoxelSound } from './sound';
import { BlockPops } from './pops';
import { BlockRipples } from './ripple';
import { PixelTowers } from './towers';

const NAME = 'voxel';

declare module '../../game/features' {
  interface FeatureMap {
    voxel: VoxelSystem;
  }
}
declare module '../../core/events' {
  interface GameEvents {
    /** B22: a voxel blast threw cubes (LOCAL position, radius, cubes thrown, rain = onto pile anchors). */
    'voxel.cubes': { position: THREE.Vector3; radius: number; cubes: number; rain: boolean };
  }
}

const _v = new THREE.Vector3();
const _fw = new THREE.Vector3();

export class VoxelSystem implements FeatureSystem {
  readonly name = NAME;
  readonly cubes: CubeSystem;
  readonly sound: VoxelSound;
  readonly towers: PixelTowers;
  readonly ripples: BlockRipples;
  readonly pops: BlockPops;
  /** Voxel lands within 9 km (checked every second). */
  near = false;
  private nearT = 0;
  private tokens = 4;
  private clock = 0;
  private dustT = 0;
  private offs: (() => void)[] = [];
  stats = { blasts: 0, craters: 0 };

  constructor(readonly ctx: GameContext) {
    this.cubes = new CubeSystem(ctx);
    this.sound = new VoxelSound(ctx);
    this.towers = new PixelTowers(ctx, this.cubes, this.sound);
    this.ripples = new BlockRipples(ctx, this.cubes);
    this.pops = new BlockPops(ctx, this.cubes, this.sound);
    this.applyLevel();
  }

  /** The cube mesher's max terrain level (low quality 1): read by the terrain workers from CONFIG.terrain. */
  private applyLevel(): void {
    const lvl = this.ctx.quality?.level === 'low' ? Math.min(1, VC.voxelMaxLevel) : VC.voxelMaxLevel;
    (CONFIG.terrain as unknown as { voxelMaxLevel?: number }).voxelMaxLevel = lvl;
  }

  init(): void {
    const ctx = this.ctx;
    ctx.engine.scene.add(this.cubes.mesh, this.towers.mesh, this.ripples.mesh);
    this.pops.hook();
    this.cubes.onLand = (x, y, z, s, sp) => {
      const cam = ctx.engine.camera.position;
      const d = Math.sqrt((x - cam.x) * (x - cam.x) + (y - cam.y) * (y - cam.y) + (z - cam.z) * (z - cam.z));
      this.sound.land(d, s, sp);
      if (s >= 4 && sp > 9 && this.clock > this.dustT && d < 600) {
        this.dustT = this.clock + 0.12;
        ctx.fx.dust(_v.set(x, y, z), 0.5 + s * 0.12, 0xe8dcc0);
      }
    };
    const ev = ctx.events;
    this.offs.push(
      ev.on('blast', (e) => this.onBlast(e.position, e.radius, e.style, e.source)),
      ev.on('physicsBudget.cleanup', () => {
        this.cubes.clear();
        this.ripples.clear();
        this.pops.clear();
      }),
      ev.on('damage.restored', (e) => {
        if (!e.near) this.towers.restore();
      }),
      ev.on('qualityChanged', () => this.applyLevel()),
    );
  }

  warmup(): void {
    warmMaterials(this.ctx, [
      { material: this.cubes.material, instanced: 'color', shadow: true, geometry: this.cubes.geometry },
      { material: this.towers.material, instanced: 'color', shadow: true, geometry: this.towers.geometry },
    ]);
  }

  /** Every voxel-style blast throws cubes (big ones rain onto piles) and, in the Voxel lands, cuts a stepped crater. */
  private onBlast(p: THREE.Vector3, R: number, style: string, source: string): void {
    if (style !== 'voxel' || !(R >= VC.minBlast)) return;
    const ctx = this.ctx;
    this.stats.blasts++;
    const count = Math.min(VC.cubesMax, Math.round(VC.cubesPerR * R));
    const rain = R >= VC.rainMin;
    let land = false;
    try {
      land = ctx.terrain?.biomeDefAt?.(p.x, p.z)?.key === 'voxel';
    } catch {
      land = false;
    }
    let g = p.y;
    try {
      g = ctx.world.groundHeightAt(p.x, p.z);
    } catch {
      /* keep */
    }
    const pal = source.startsWith('voxel.tower') ? CUBE_PAL.tower : !land ? CUBE_PAL.ground : g > 380 ? CUBE_PAL.snow : g > 260 ? CUBE_PAL.high : CUBE_PAL.ground;
    const n = this.cubes.eject(p.x, Math.max(p.y, g), p.z, R, count, rain, pal, 1, R * VC.rethrowK);
    const cam = ctx.engine.camera.position;
    if (rain) {
      this.sound.rain(cam.distanceTo(p));
      if (n >= 40) ctx.events.emit('bigMoment', { position: p.clone(), score: 1.1, kind: 'voxel.rain', radius: VC.rainReach });
    }
    // the square shockwave: the ground's blocks ripple out from big blasts
    if (land && R >= 10) this.ripples.start(p.x, p.z, R);
    ctx.events.emit('voxel.cubes', { position: p, radius: R, cubes: n, rain });
    // a stepped crater (W06, quantised by the voxel columns); D04 cuts the big ones itself
    if (land && R >= VC.craterMin && R < VC.craterMax && ctx.terrain?.addModifier && this.tokens >= 1 && Math.abs(p.y - g) < R * 0.6) {
      this.tokens -= 1;
      const o = ctx.origin.offset;
      const r = R * VC.craterK;
      try {
        ctx.terrain.addModifier({ kind: 'crater', ax: p.x + o.x, az: p.z + o.z, r, depth: r * VC.craterDepthK, rim: r * 0.12, source: 'B22' });
        this.stats.craters++;
      } catch {
        /* the terrain refused */
      }
    }
  }

  update(dt: number): void {
    const ctx = this.ctx;
    const realDt = ctx.engine.realDt ?? dt;
    this.clock += realDt;
    this.tokens = Math.min(4, this.tokens + realDt / 3);
    if ((this.nearT -= realDt) <= 0) {
      this.nearT = 1;
      try {
        this.near = (ctx.terrain?.biomeWeightNear?.(NAME, 9000) ?? 0) > 0;
      } catch {
        this.near = false;
      }
      this.pops.hook();
    }
    this.cubes.update(dt);
    this.towers.update(dt, this.near);
    this.ripples.update(dt);
    this.pops.update();
  }

  /** A cube rain (a voxel blast of radius r) at a LOCAL point. */
  rainAt(p: THREE.Vector3, r: number): string {
    const ctx = this.ctx;
    const before = this.cubes.stats.thrown;
    if (ctx.fx.blast) ctx.fx.blast({ position: p.clone(), radius: r, style: 'voxel', source: 'voxel.cuberain' });
    else this.onBlast(p, r, 'voxel', 'voxel.cuberain');
    const n = this.cubes.stats.thrown - before;
    const t = this.cubes.tallestPile();
    return `🟩 cube rain r ${Math.round(r)} m: ${n} cubes ${r >= VC.rainMin ? `raining onto ${Math.min(4, this.cubes.anchors.length)} piles` : 'thrown'} · ${this.cubes.persistent} settled · tallest pile ${t ? `${t.cubes} cubes (${t.cubes * 4} m)` : 'none yet'}`;
  }

  status(): Record<string, unknown> {
    const t = this.cubes.tallestPile();
    return {
      near: this.near,
      cubes: this.cubes.persistent,
      flying: this.cubes.flying,
      bodies: this.cubes.bodies,
      piles: this.cubes.stats.piles,
      pileColliders: this.cubes.stats.colliders,
      tallestPile: t ? t.cubes : 0,
      thrown: this.cubes.stats.thrown,
      rains: this.cubes.stats.rains,
      blasts: this.stats.blasts,
      craters: this.stats.craters,
      towers: this.towers.stats.towers,
      towerChunks: this.towers.stats.chunks,
      chunksBroken: this.towers.stats.broken,
      chunksFalling: this.towers.stats.falling,
      towersFelled: this.towers.stats.felled,
      ripples: this.ripples.stats.ripples,
      popped: this.pops.stats.popped,
      meshLevel: (CONFIG.terrain as unknown as { voxelMaxLevel?: number }).voxelMaxLevel ?? 2,
    };
  }

  dispose(): void {
    for (const f of this.offs) f();
    this.offs.length = 0;
    this.towers.dispose();
    this.ripples.dispose();
    this.cubes.dispose();
    this.sound.dispose();
  }
}

let sys: VoxelSystem | null = null;
registerFeature({ name: NAME, ids: ['B22'], slot: 'fx', order: 6, create: (ctx) => (sys = new VoxelSystem(ctx)) });

// ─────────────────────────────── helpers ───────────────────────────────

function focusAbs(ctx: GameContext): { x: number; y: number; z: number } {
  const f = ctx.control?.active?.focus ?? ctx.engine.camera.position;
  return { x: f.x + ctx.origin.offset.x, y: f.y, z: f.z + ctx.origin.offset.z };
}
function say(ctx: GameContext, text: string): void {
  ctx.events.emit('toast', { text: text.startsWith('error: ') ? text.slice(7) : text });
}
function numAfter(w: string[], key: string): number {
  const i = w.indexOf(key);
  const v = i >= 0 ? parseFloat(w[i + 1] ?? '') : NaN;
  return Number.isFinite(v) ? v : NaN;
}
const deg = (dx: number, dz: number) => (((Math.atan2(dx, -dz) * 180) / Math.PI) % 360 + 360) % 360;
const km = (m: number) => (m >= 1000 ? `${(m / 1000).toFixed(1)} km` : `${Math.round(m)} m`);

/** Where to search from: you (in / near the Voxel lands), else the nearest Voxel lands site. ABSOLUTE. */
function searchFrom(ctx: GameContext, at?: { x: number; z: number }): { x: number; z: number; far: boolean } | null {
  const p = at ?? focusAbs(ctx);
  // biomeWeightNear looks around the player: only meaningful for the live focus
  if (!at && (ctx.terrain?.biomeWeightNear?.(NAME, 6000) ?? 0) > 0) return { x: p.x, z: p.z, far: false };
  if (at && isVoxel(ctx, p.x, p.z)) return { x: p.x, z: p.z, far: false };
  const s = ctx.terrain?.findBiome?.(NAME, p.x, p.z);
  return s ? { x: s.ax, z: s.az, far: true } : null;
}
function isVoxel(ctx: GameContext, ax: number, az: number): boolean {
  const o = ctx.origin.offset;
  try {
    return ctx.terrain?.biomeDefAt?.(ax - o.x, az - o.z)?.key === NAME;
  } catch {
    return false;
  }
}

/** The nearest Stair Mountain standing in the Voxel lands (ABSOLUTE). */
function findStair(ctx: GameContext, at?: { x: number; z: number } | null): StairSite | null {
  const from = at === undefined ? searchFrom(ctx) : at;
  if (!from) return null;
  const R = 30000;
  const list = stairsInRect(CONFIG.game.seed, from.x - R, from.z - R, from.x + R, from.z + R, []);
  list.sort((a, b) => len2(a.x - from.x, a.z - from.z) - len2(b.x - from.x, b.z - from.z));
  for (const s of list) if (isVoxel(ctx, s.x, s.z)) return s;
  return null;
}

/** The nearest cube lake in the Voxel lands (ABSOLUTE). */
function findLake(ctx: GameContext, at?: { x: number; z: number } | null): Lake | null {
  const from = at === undefined ? searchFrom(ctx) : at;
  if (!from) return null;
  const R = 12000;
  const list = lakesInRect(from.x - R, from.z - R, from.x + R, from.z + R, CONFIG.game.seed, []);
  list.sort((a, b) => len2(a.x - from.x, a.z - from.z) - len2(b.x - from.x, b.z - from.z));
  for (const L of list) if (isVoxel(ctx, L.x, L.z)) return L;
  return null;
}

/** Where the camera looks: physics ray (600 m), else the ground marched along the view, else 70 m ahead. LOCAL. */
function crosshair(ctx: GameContext, out: THREE.Vector3): THREE.Vector3 {
  const cam = ctx.engine.camera;
  cam.getWorldDirection(_fw);
  try {
    const hit = ctx.physics.raycast(cam.position, _fw, 600, groups(G.ALL, G.WORLD));
    if (hit && hit.toi > 8) return out.copy(cam.position).addScaledVector(_fw, hit.toi);
  } catch {
    /* physics busy */
  }
  for (let t = 10; t < 600; t += 8) {
    out.copy(cam.position).addScaledVector(_fw, t);
    let g = -1e9;
    try {
      g = ctx.world.groundHeightAt(out.x, out.z);
    } catch {
      break;
    }
    if (out.y <= g) {
      out.y = g;
      return out;
    }
  }
  return ahead(ctx, 70, out);
}
function ahead(ctx: GameContext, d: number, out: THREE.Vector3): THREE.Vector3 {
  const f = ctx.control?.active?.focus ?? ctx.engine.camera.position;
  ctx.engine.camera.getWorldDirection(_fw);
  _fw.y = 0;
  if (_fw.lengthSq() < 1e-6) _fw.set(0, 0, 1);
  _fw.normalize();
  out.copy(f).addScaledVector(_fw, d);
  try {
    out.y = ctx.world.groundHeightAt(out.x, out.z);
  } catch {
    /* keep */
  }
  return out;
}

/** The nearest Pixel Tower of the Voxel lands (the big one first when `big`, else the big one within 6 km). */
function findTower(ctx: GameContext, big = false, at?: { x: number; z: number } | null): TowerSite | null {
  const S = sys;
  const from = at === undefined ? searchFrom(ctx) : at;
  if (!S || !from) return null;
  const list = S.towers.sitesNear(from.x, from.z, big ? 16000 : 9000);
  if (!list.length) return null;
  const b = list.find((t) => t.big);
  if (b && (big || len2(b.x - from.x, b.z - from.z) < 6000)) return b;
  return list[0];
}
const towerName = (t: TowerSite) => (t.big ? 'the Pixel Tower' : 'a pixel tower');

// ─────────────────────────────── commands ───────────────────────────────

function towerCmd(args: string[], ctx: GameContext): string {
  const S = sys;
  if (!S) return 'error: voxel lands not ready';
  const a = args[0] ?? 'go';
  const big = args.includes('big') || args.includes('pixel');
  const t = findTower(ctx, big);
  if (!t) return 'error: no pixel tower found near the Voxel lands (voxel go first)';
  const m = S.towers.measure(t);
  if (a === 'fall' || a === 'topple' || a === 'fell') {
    const st = S.towers.tower(t.key);
    if (!st) return `error: ${towerName(t)} is ${Math.round(len2(t.x - focusAbs(ctx).x, t.z - focusAbs(ctx).z))} m away: come within 8 km (tower go)`;
    const p = focusAbs(ctx);
    let dx = p.x - t.x;
    let dz = p.z - t.z;
    const l = len2(dx, dz) || 1;
    dx /= l;
    dz /= l;
    const n = S.towers.topple(t.key, dx, dz);
    return n ? `🟩 ${towerName(t)} (${Math.round(m.height)} m) falls toward you: ${n} chunks of 4 × 4 × 4 cubes coming down` : `${towerName(t)} has nothing left standing to fell`;
  }
  if (a === 'status') {
    const st = S.towers.tower(t.key);
    return `🟩 ${towerName(t)}: ${Math.round(m.height)} m on a pad at ${Math.round(m.base)} m (abs ${Math.round(t.x)} ${Math.round(t.z)})${st ? ` · ${st.standing}/${st.total} chunks standing` : ' · not built yet (> 8 km)'} · towers built ${S.towers.stats.towers}, chunks broken ${S.towers.stats.broken}`;
  }
  // go: 1.8 km south of it facing north (ground), or in the air
  const air = args.includes('air') || args.includes('jet');
  const via = args.includes('car') ? ' car' : args.includes('hero') ? ' hero' : '';
  const d = air ? 2600 : 1800;
  const r = ctx.commands.exec(`teleport at ${Math.round(t.x)} ${Math.round(t.z + d)} agl ${air ? Math.round(m.height * 0.6) : 3} heading 0${via}`);
  return `${r} · 🟩 ${towerName(t)}: ${Math.round(m.height)} m of 4 m cubes, ${(d / 1000).toFixed(1)} km north of you (target tower)`;
}

function cuberainCmd(args: string[], ctx: GameContext): string {
  const S = sys;
  if (!S) return 'error: voxel lands not ready';
  const r0 = parseFloat(args[0] ?? '');
  const r = Number.isFinite(r0) ? Math.max(3, Math.min(120, r0)) : 30;
  const p = new THREE.Vector3();
  const o = ctx.origin.offset;
  if (args.includes('here')) {
    const f = ctx.control?.active?.focus ?? ctx.engine.camera.position;
    p.copy(f);
    try {
      p.y = ctx.world.groundHeightAt(p.x, p.z);
    } catch {
      /* keep */
    }
  } else if (args.includes('at')) {
    const ax = numAfter(args, 'at');
    const i = args.indexOf('at');
    const az = parseFloat(args[i + 2] ?? '');
    if (!Number.isFinite(ax) || !Number.isFinite(az)) return 'error: cuberain [r] at X Z (absolute)';
    p.set(ax - o.x, 0, az - o.z);
    try {
      p.y = ctx.world.groundHeightAt(p.x, p.z);
    } catch {
      /* keep */
    }
  } else if (args.includes('ahead')) {
    const d = numAfter(args, 'ahead');
    ahead(ctx, Number.isFinite(d) ? d : 70, p);
  } else if (args.includes('pile')) {
    const t = S.cubes.tallestPile();
    if (!t) return 'error: no cube pile yet (cuberain 30 first)';
    p.set(t.x - o.x, t.y, t.z - o.z);
  } else {
    crosshair(ctx, p);
    // too far to see the cubes land: 70 m ahead instead
    const f = ctx.control?.active?.focus ?? ctx.engine.camera.position;
    if (p.distanceTo(f) > 400) ahead(ctx, 70, p);
  }
  return S.rainAt(p, r);
}

function cubesCmd(args: string[], ctx: GameContext): string {
  const S = sys;
  if (!S) return 'error: voxel lands not ready';
  const a = args[0] ?? 'status';
  if (a === 'clear' || a === 'reset') {
    const n = S.cubes.persistent + S.cubes.flying;
    S.cubes.clear();
    return `🧹 ${n} cubes cleared (piles and their colliders gone)`;
  }
  if (a === 'go' || a === 'pile') {
    const t = S.cubes.tallestPile();
    if (!t) return 'error: no cube pile yet (cuberain 30 first)';
    return ctx.commands.exec(`teleport at ${Math.round(t.x)} ${Math.round(t.z + 60)} agl 3 heading 0`);
  }
  const s = S.status();
  return `🟩 cubes: ${s.cubes} settled (cap ${S.cubes.persistCap}), ${s.flying} flying (${s.bodies} Rapier), ${s.piles} pile columns, tallest ${s.tallestPile} cubes, ${s.pileColliders} pile colliders · ${s.thrown} thrown in ${s.blasts} blasts (${s.rains} rains), ${s.craters} stepped craters`;
}

function voxelCmd(args: string[], ctx: GameContext): string {
  const S = sys;
  if (!S) return 'error: voxel lands not ready';
  const a = args[0] ?? 'status';
  if (a === 'go') {
    const rest = args.slice(1);
    const air = rest.includes('air') || rest.includes('jet');
    const agl = numAfter(rest, 'agl');
    return ctx.commands.exec(`biome go voxel${Number.isFinite(agl) ? ` agl ${agl}` : air ? ' agl 250' : ''}${rest.includes('car') ? ' car' : rest.includes('hero') ? ' hero' : air ? ' jet' : ''}`);
  }
  if (a === 'stair' || a === 'stairs' || a === 'mountain') return stairCmd(args.slice(1), ctx);
  if (a === 'lake') {
    const L = findLake(ctx);
    if (!L) return 'error: no cube lake found near the Voxel lands';
    return ctx.commands.exec(`teleport at ${Math.round(L.x)} ${Math.round(L.z + L.R + 70)} agl 3 heading 0`);
  }
  const s = S.status();
  const p = focusAbs(ctx);
  const st = findStair(ctx);
  return `🟩 Voxel lands ${S.near ? 'around you' : 'not near'} · cubes ${s.cubes} settled / ${s.flying} flying · tallest pile ${s.tallestPile} · cube mesher up to terrain level ${s.meshLevel}${st ? ` · nearest Stair Mountain ${km(len2(st.x - p.x, st.z - p.z))} at ${Math.round(deg(st.x - p.x, st.z - p.z))}°` : ''}`;
}

function stairCmd(args: string[], ctx: GameContext): string {
  const st = findStair(ctx);
  if (!st) return 'error: no Stair Mountain found near the Voxel lands';
  const top = args.includes('top');
  const R = STAIR.tiers * STAIR.tread;
  const H = STAIR.base + STAIR.tiers * STAIR.tierH;
  if (top) return ctx.commands.exec(`teleport at ${Math.round(st.x)} ${Math.round(st.z)} agl 4 heading 0`);
  const via = args.includes('car') ? ' car' : args.includes('hero') ? ' hero' : '';
  return ctx.commands.exec(`teleport at ${Math.round(st.x)} ${Math.round(st.z + R + 900)} agl ${via ? 3 : Math.round(H * 0.6)} heading 0${via}`) + ` · Stair Mountain: 30 tiers, ${Math.round(H)} m`;
}

registerAgentCommand('cuberain', (a, _r, ctx) => cuberainCmd(a, ctx), 'cuberain [r = 30] [here | ahead N | at X Z | pile] · a voxel blast of radius r at the crosshair (else 70 m ahead): cubes fly out, tumble and STAY where they land; r ≥ 25 rains them onto 3–4 pile anchors that later rains reuse, so the same spot ten times builds a drivable cube mountain', { feature: NAME, aliases: ['cubeblast'] });
registerAgentCommand('cubes', (a, _r, ctx) => cubesCmd(a, ctx), 'cubes [status | clear | go] · the settled voxel cubes (≤ 2,000, oldest fade), the piles and their colliders; clear removes them all; go = drive up to the tallest pile', { feature: NAME });
registerAgentCommand('tower', (a, _r, ctx) => towerCmd(a, ctx), 'tower [go [big] [air|car|hero] | fall | status] · the nearest pixel tower of the Voxel lands (a cube castle 80–220 m; big = the 220 m Pixel Tower): go = 1.8 km south of it facing it (target tower aims at its middle), fall = it comes down toward you chunk by chunk (4 × 4 × 4 cubes that shatter where they land)', { feature: NAME, aliases: ['pixeltower'] });
registerAgentCommand('voxel', (a, _r, ctx) => voxelCmd(a, ctx), 'voxel [status | go [car|air|hero] [agl N] | stair [top|car] | lake] · the Voxel lands (B22): status, go there, the nearest Stair Mountain (700 m step pyramid), the nearest cube lake', { feature: NAME, aliases: ['voxels'] });

registerAgentState(NAME, () => (sys ? sys.status() : null));

// ─────────────────────────────── places, targets ───────────────────────────────

// ASK-T1-mxr31e5j: answered from the cache; a new region is searched in ctx.tasks steps after the arrival (lazyPlaces)
function* voxelPlaceSteps(ctx: GameContext, ax: number, az: number): PlaceSteps {
  const S = sys;
  const list: PlaceDef[] = [];
  if (!S) return list;
  let from: { x: number; z: number } | null = null;
  try {
    from = searchFrom(ctx, { x: ax, z: az });
  } catch {
    from = null; // no terrain yet
  }
  yield;
  if (!from) return list;
  try {
    const st = findStair(ctx, from);
    if (st) {
      const R = STAIR.tiers * STAIR.tread;
      list.push({ id: 'voxel.stair-mountain', name: 'Voxel lands · Stair Mountain', icon: '🔺', category: 'biome', feature: NAME, ax: st.x, az: st.z + R + 900, ring: 4, blurb: 'A perfect step pyramid of pastel blocks: 30 tiers of 20 m, 700 m tall, snow on the top tiers.', arrive: { agl: 420, speed: 0, heading: 0 } });
    }
  } catch {
    /* no terrain yet */
  }
  yield;
  try {
    const tw = findTower(ctx, true, from);
    if (tw) {
      const h = S.towers.heightOf(tw);
      list.push({ id: 'voxel.pixel-tower', name: `Voxel lands · ${tw.big ? 'Pixel Tower' : 'Pixel tower'}`, icon: '🏰', category: 'biome', feature: NAME, ax: tw.x, az: tw.z + 1800, ring: 4, blurb: `A ${Math.round(h)} m castle of pastel cubes. Fly a jumbo through it: it breaks into 4 × 4 × 4 chunks that shatter into cubes where they land.`, arrive: { agl: 3, speed: 0, heading: 0 } });
    }
  } catch {
    /* no terrain yet */
  }
  yield;
  try {
    const L = findLake(ctx, from);
    if (L) list.push({ id: 'voxel.cube-lake', name: 'Voxel lands · Cube Lake', icon: '🟦', category: 'biome', feature: NAME, ax: L.x, az: L.z + L.R + 70, ring: 4, blurb: 'A flat blue lake in a stepped block basin, sand-block shores, block trees all round.', arrive: { agl: 3, speed: 0, heading: 0 } });
  } catch {
    /* no terrain yet */
  }
  return list;
}
registerPlace(lazyPlaces({ feature: NAME, reuse: 10000, ready: (ctx) => !!sys && !!ctx.terrain?.findBiome, steps: voxelPlaceSteps }));

registerTargetProvider((words, ctx) => {
  if (!sys || !words.length) return null;
  const w0 = words[0];
  if (w0 === 'pile' || (w0 === 'cube' && words[1] === 'pile')) {
    const t = sys.cubes.tallestPile();
    return t ? { x: t.x, z: t.z, name: 'the cube pile' } : null;
  }
  if (w0 === 'pixel' || ((w0 === 'tower' || w0 === 'castle') && (ctx.terrain?.biomeWeightNear?.(NAME, 6000) ?? 0) > 0)) {
    const t = findTower(ctx, words.includes('big') || w0 === 'pixel');
    return t ? { x: t.x, z: t.z, name: t.big ? 'the Pixel Tower' : 'the pixel tower' } : null;
  }
  if (w0 === 'stair' || (w0 === 'stair' && words[1] === 'mountain')) {
    const st = findStair(ctx);
    return st ? { x: st.x, z: st.z, name: 'the Stair Mountain' } : null;
  }
  return null;
}, NAME);

registerAimProvider((ax, az, ctx) => {
  // a homing plane aimed at a pixel tower flies into its middle
  const S = sys;
  if (!S || !S.near) return null;
  for (const t of S.towers.sitesNear(ax, az, 80)) {
    if (len2(t.x - ax, t.z - az) > 40) continue;
    const m = S.towers.measure(t);
    void ctx;
    return m.base + m.height * 0.55;
  }
  return null;
}, NAME);

// ─────────────────────────────── god menu, Codex ───────────────────────────────

const GOD: { id: string; label: string; icon: string; command: string }[] = [
  { id: 'voxel.rain', label: 'Cube rain at the crosshair', icon: '🟩', command: 'cuberain 30' },
  { id: 'voxel.go', label: 'Drive in the Voxel lands', icon: '🚗', command: 'biome go voxel car' },
  { id: 'voxel.stair', label: 'Fly to a Stair Mountain', icon: '🔺', command: 'voxel stair' },
  { id: 'voxel.tower', label: 'Go to the Pixel Tower', icon: '🏰', command: 'tower go big' },
  { id: 'voxel.towerJumbo', label: 'Jumbo through the Pixel Tower', icon: '✈️', command: 'tower go big; fly jumbo agl 150 target pixel tower in 10' },
  { id: 'voxel.towerFall', label: 'Fell the nearest pixel tower', icon: '💥', command: 'tower fall' },
  { id: 'voxel.lake', label: 'Go to a cube lake', icon: '🟦', command: 'voxel lake' },
  { id: 'voxel.clear', label: 'Clear the settled cubes', icon: '🧹', command: 'cubes clear' },
];
for (const g of GOD) {
  registerGodItem({
    id: g.id,
    tab: 'chaos',
    section: 'Voxel lands',
    label: g.label,
    icon: g.icon,
    feature: NAME,
    kind: 'button',
    command: g.command,
    onPress: () => {
      const ctx = sys?.ctx;
      if (ctx) say(ctx, ctx.commands.run(g.command).split('\n')[0] ?? '');
    },
  });
}

registerCodex({
  id: 'B22',
  title: 'Voxel lands',
  pitch:
    'A world of pastel cubes: every blast pops cubes that pile up where they land. Far out east the world snaps to a 4 m grid: terraced hills of soft pastel blocks, pixel-step cliffs, flat blue cube lakes with sand-block shores, block trees with cubic crowns, cube flowers, snow-capped block tops, 700 m Stair Mountains and floating cube islands 300 m up. Blow anything up and the ground answers in cubes: a stepped crater opens and dozens of bevelled blocks fly out, tumble and bounce down the terraces, plucking little notes as they land, and they STAY there. Big blasts throw them up to 200 m and they rain down onto piles; bomb the same spot again and again and the piles grow into a cube mountain you can drive up.',
  category: 'World',
  feature: NAME,
  controls: {
    pc: 'No new keys. Tab → Teleport → Biomes → Voxel lands, or Places → Stair Mountain / Cube Lake. Tab → Chaos → Voxel lands → Cube rain at the crosshair, Fly to a Stair Mountain, Clear the settled cubes. Every bomb, rocket or crash here throws cubes.',
    pad: 'GOD → Teleport → Biomes → Voxel lands · GOD → Chaos → Voxel lands → Cube rain.',
    phone: '☰ GOD → Teleport → Biomes → Voxel lands · ☰ → Chaos → Voxel lands → Cube rain.',
  },
  tryIt: 'day; biome go voxel car; wait 2; cuberain 30',
});
