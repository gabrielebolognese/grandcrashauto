/**
 * B19 · Megastructure wastes (T4) — the live module of the def src/terrain/biomes/defs/b19-mega.ts (Codex 'B19').
 * South-west in ring 3 the land turns grey and straight: this module draws the 3 km great walls of the pure lattice
 * src/terrain/gen/walls.ts (`walls.ts`: LOD instancing, colliders, D01 hits, the 25 s scripted topple), the wall
 * siren (`sirens.ts`: beacons, the chase, horns, searchlights), the landing show (dust wall, crush, boom, sonic boom of
 * the top edge), the dead crawlers (`crawler.ts`) and the waste's sounds (`sound.ts`). Monoliths and arcologies are
 * W04 giant rules of the def. Feature `mega` = `ctx.features.mega`.
 */
import * as THREE from 'three';
import { CONFIG } from '../../config';
import { len2, len3 } from '../../core/math';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import { registerFeature, type FeatureSystem } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerPlace, registerTargetProvider, type PlaceDef } from '../../game/registry';
import { WALL, junctionsInRect, type WallJunction } from '../../terrain/gen/walls';
import { WonderDust } from '../wonders/Dust';
import { MC } from './config';
import { Arcologies } from './arcology';
import { CrawlerSystem } from './crawler';
import { Sirens } from './sirens';
import { MegaSound } from './sound';
import { ST, WallSystem, type PanelRec } from './walls';

const NAME = 'mega';
const TEST = typeof location !== 'undefined' && new URLSearchParams(location.search).has('megatest');

declare module '../../game/features' {
  interface FeatureMap {
    mega: MegaSystem;
  }
}

declare module '../../core/events' {
  interface GameEvents {
    /** B19: a wall panel started to fall / landed (ABSOLUTE centre of its base, the fall side's normal). */
    'mega.panel': { phase: 'fall' | 'land'; ax: number; az: number; nx: number; nz: number; height: number };
  }
}

const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();

export class MegaSystem implements FeatureSystem {
  readonly name = NAME;
  readonly sound: MegaSound;
  readonly walls: WallSystem;
  readonly sirens: Sirens;
  readonly dust: WonderDust;
  readonly crawlers: CrawlerSystem;
  readonly arcologies: Arcologies;
  /** B19 within 30 km of the camera (checked every second; walls are drawn while it is). */
  near = false;
  private nearT = 0;
  private offs: (() => void)[] = [];
  private testT = TEST ? 0 : -1;
  private clock = 0;
  private shakes: { t: number; a: number; d: number }[] = [];
  /** Director subject: the falling panel's top edge (LOCAL, updated per frame). */
  readonly proxy = new THREE.Object3D();
  private spillT = 0;
  private humT = 0;
  private humD = Infinity;
  private slowUntil = 0;
  readonly stats = { falls: 0, landings: 0, booms: 0 };

  constructor(readonly ctx: GameContext) {
    this.sound = new MegaSound(ctx);
    this.walls = new WallSystem(ctx);
    this.sirens = new Sirens(ctx, this.walls, this.sound);
    this.dust = new WonderDust(ctx, { cap: 320, color: 0xb8b0a0, name: 'mega.dust' });
    this.crawlers = new CrawlerSystem(ctx, this.sound, this.dust);
    this.arcologies = new Arcologies(ctx, this.dust);
    this.proxy.name = 'mega.proxy';
    this.proxy.userData.noOriginShift = true;
    this.walls.onRebuilt = () => this.sirens.rebuildBeacons();
    this.walls.onFall = (r) => this.onFall(r);
    this.walls.onLand = (r) => this.onLand(r);
  }

  init(): void {
    const ctx = this.ctx;
    ctx.engine.scene.add(this.walls.mesh, this.sirens.points, this.sirens.beams);
    this.dust.init();
    this.crawlers.init();
    this.arcologies.init();
    const ev = ctx.events;
    this.offs.push(
      ev.on('damage.restored', (e) => {
        if (e.near) return;
        this.walls.restore();
        this.crawlers.restore();
        this.arcologies.restore();
      }),
      ev.on('planeImpact', (e) => {
        if (!this.near || e.replay) return;
        this.arcologies.onPlaneImpact(e.position);
      }),
      ev.on('originShift', (e) => {
        this.crawlers.onOriginShift(e.delta.x, e.delta.z);
      }),
    );
  }

  warmup(): void {
    warmMaterials(this.ctx, [
      { material: this.walls.material, instanced: true, geometry: this.walls.mesh.geometry },
      { material: this.sirens.beaconMat, points: true, geometry: this.sirens.points.geometry },
      { material: this.sirens.beamMat, instanced: true, geometry: this.sirens.beams.geometry },
      ...this.crawlers.materials(),
      ...this.arcologies.materials(),
    ]);
  }

  update(dt: number): void {
    const ctx = this.ctx;
    const realDt = ctx.engine.realDt ?? dt;
    this.clock += realDt;
    if ((this.nearT -= realDt) <= 0) {
      this.nearT = 1;
      let w = 0;
      try {
        w = ctx.terrain?.biomeWeightNear?.(NAME, 30000) ?? 0;
      } catch {
        w = 0;
      }
      const suspended = !!(ctx.terrain as unknown as { suspended?: boolean } | undefined)?.suspended;
      this.near = w > 0 && !suspended;
      this.walls.setActive(this.near || this.walls.stats.falling > 0);
    }
    this.walls.update(dt, realDt);
    this.sirens.update(realDt);
    this.crawlers.update(dt, realDt, this.near);
    this.arcologies.update(dt, realDt, this.near);
    this.dust.update(dt);
    this.fallFx(dt);
    // the delayed shakes (the boom arrives at 343 m/s)
    for (let k = this.shakes.length - 1; k >= 0; k--) {
      const s = this.shakes[k];
      if ((s.t -= realDt) > 0) continue;
      this.shakes.splice(k, 1);
      ctx.cameraRig.shake(s.a, s.d);
    }
    // hovering monoliths hum (2 Hz scan of W04's giants)
    if ((this.humT -= realDt) <= 0) {
      this.humT = 0.5;
      this.humD = Infinity;
      if (this.near) {
        const f = ctx.control?.active?.focus ?? ctx.engine.camera.position;
        try {
          for (const g of ctx.terrain.giants?.near(f.x, f.z, 1500) ?? []) {
            if (g.kind !== 'megaSlabWide' || g.state !== 'standing') continue;
            const o = ctx.origin.offset;
            this.humD = Math.min(this.humD, len3(g.ax - o.x - f.x, g.ay + 20 - f.y, g.az - o.z - f.z));
          }
        } catch {
          /* giants off */
        }
      }
    }
    this.sound.hum(this.humD);
    if (this.slowUntil > 0 && this.clock > this.slowUntil) {
      this.slowUntil = 0;
      ctx.game.holdTimeScale(NAME, null);
    }
    // ?megatest: the chain after autostart (the one smoke run)
    if (this.testT >= 0 && ctx.game.state === 'driving' && (this.testT += realDt) > 1.5) {
      this.testT = -1;
      console.warn('[mega] megatest:', ctx.commands.run('day; wall go air; wait 10; panel drop nearest; wait 30; crawler wake; wait 20; mega status'));
    }
  }

  // ─────────────────────────────── the fall show ───────────────────────────────

  private onFall(r: PanelRec): void {
    const ctx = this.ctx;
    this.stats.falls++;
    this.sirens.breach(r);
    const P = r.P;
    const o = ctx.origin.offset;
    // the base gives: dust bursting out of both faces, a groan
    for (let i = 0; i < 10; i++) {
      const a = (i / 9 - 0.5) * P.len;
      for (const sd of [-1, 1]) {
        this.dust.puff(P.ax + P.dx * a + P.nx * sd * (WALL.thick / 2 + 10) - o.x, r.yc + 15, P.az + P.dz * a + P.nz * sd * (WALL.thick / 2 + 10) - o.z, P.nx * sd * 14, 4, P.nz * sd * 14, 70, 4, 22, 0.6, 0.2, 0.3, 0.4);
      }
    }
    _v.set(P.ax - o.x, r.yc + 60, P.az - o.z);
    ctx.events.emit('wonders.sfx', { kind: 'groan', position: _v.clone(), size: 3000 });
    ctx.events.emit('wonders.sfx', { kind: 'crack', position: _v.clone(), size: 900 });
    ctx.events.emit('mega.panel', { phase: 'fall', ax: P.ax, az: P.az, nx: P.nx * r.side, nz: P.nz * r.side, height: P.h });
    // the director: anticipation on the top edge, the moment = the slam
    this.placeProxy(r);
    if (!this.proxy.parent) ctx.engine.scene.add(this.proxy);
    try {
      (ctx as unknown as { director?: { request?(o: unknown): boolean } }).director?.request?.({ position: this.proxy.position.clone(), subject: this.proxy, predictedAt: MC.fallTime, kind: 'mega.panel', radius: 1600, score: 2.4 });
    } catch {
      /* F03 off */
    }
    ctx.events.emit('toast', { text: `🚨 WALL BREACH · a ${Math.round(P.h)} m panel is falling · sirens along the wall` });
  }

  /** The proxy on the falling panel's top edge (LOCAL). */
  private placeProxy(r: PanelRec): void {
    const th = r.side * this.walls.fallAngle(r.fallT);
    const H = r.yc + r.P.h - (r.y0 + 24);
    const o = this.ctx.origin.offset;
    this.proxy.position.set(r.P.ax + r.P.nx * Math.sin(th) * H - o.x, r.y0 + 24 + Math.cos(th) * H, r.P.az + r.P.nz * Math.sin(th) * H - o.z);
  }

  /** Per frame while panels fall: the proxy, dust spilling off the top edge, the top edge's sonic boom. */
  private fallFx(dt: number): void {
    let any: PanelRec | null = null;
    for (const r of this.walls.visible) if (r.state === ST.falling) any = r;
    if (!any) {
      if (this.proxy.parent) this.proxy.removeFromParent();
      return;
    }
    const r = any;
    this.placeProxy(r);
    const o = this.ctx.origin.offset;
    const P = r.P;
    const H = r.yc + P.h - (r.y0 + 24);
    // tip speed: dθ/dt × H
    const w = (this.walls.fallAngle(r.fallT + 0.05) - this.walls.fallAngle(r.fallT)) / 0.05;
    const tip = w * H;
    if (!r.boomed && tip > 343) {
      r.boomed = true;
      this.stats.booms++;
      const th = r.side * this.walls.fallAngle(r.fallT);
      const vx = P.nx * r.side * Math.cos(th) * tip;
      const vz = P.nz * r.side * Math.cos(th) * tip;
      try {
        this.ctx.events.emit('sonicBoom', { position: this.proxy.position.clone(), velocity: new THREE.Vector3(vx, -Math.abs(Math.sin(th)) * tip, vz) });
      } catch {
        /* typed event missing */
      }
      this.ctx.events.emit('wonders.sfx', { kind: 'crack', position: this.proxy.position.clone(), size: 2600 });
      this.ctx.events.emit('toast', { text: '💥 the top of the wall breaks the sound barrier' });
    }
    if ((this.spillT -= dt) <= 0) {
      this.spillT = 0.35;
      const th = r.side * this.walls.fallAngle(r.fallT);
      for (let i = 0; i < 2; i++) {
        const a = (Math.random() - 0.5) * P.len;
        const hh = H * (0.55 + 0.45 * Math.random());
        this.dust.spill(P.ax + P.dx * a + P.nx * Math.sin(th) * hh - o.x, r.y0 + 24 + Math.cos(th) * hh, P.az + P.dz * a + P.nz * Math.sin(th) * hh - o.z, 60 + 60 * Math.random());
      }
    }
  }

  /** The slam: a dust wall rolling out of both long sides, the crush, the boom, the shake, the neighbours hit. */
  private onLand(r: PanelRec): void {
    const ctx = this.ctx;
    this.stats.landings++;
    const P = r.P;
    const o = ctx.origin.offset;
    const s = r.side;
    const L = r.yc + P.h - r.yc;
    const ps = Math.max(0.35, ctx.quality.current.particleScale ?? 1);
    const cam = ctx.engine.camera.position;
    let dMin = Infinity;
    const steps = 7;
    for (let i = 0; i <= steps; i++) {
      const u = (i / steps) * L;
      const x = P.ax + P.nx * s * (WALL.thick / 2 + u) - o.x;
      const z = P.az + P.nz * s * (WALL.thick / 2 + u) - o.z;
      const y = r.yc;
      dMin = Math.min(dMin, len3(x - cam.x, y - cam.y, z - cam.z));
      this.dust.impact(x, y, z, 220, 0.9, 10 * ps);
      // the rolling wall: puffs racing out of both long sides along ±d
      for (const sd of [-1, 1]) {
        const sp = 45 + 30 * Math.random();
        this.dust.puff(x + P.dx * sd * P.len * 0.5, y + 30, z + P.dz * sd * P.len * 0.5, P.dx * sd * sp, 6, P.dz * sd * sp, 140, 9, 34, 0.7, 0.15, 0.12, 0.5);
      }
      _v.set(x, y + 20, z);
      try {
        ctx.damage?.apply({ position: _v.clone(), radius: 330, impulse: 70, kind: 'crush', source: 'mega.panel', sourceRef: this.walls, falloff: 'smooth', legacyEvent: i === Math.round(steps / 2) });
      } catch {
        /* D01 off */
      }
      ctx.terrain.blastTrees?.(_v, 320);
    }
    // the boom from the middle of the slab
    const mx = P.ax + P.nx * s * (WALL.thick / 2 + L / 2) - o.x;
    const mz = P.az + P.nz * s * (WALL.thick / 2 + L / 2) - o.z;
    _v2.set(mx, r.yc + 40, mz);
    ctx.events.emit('wonders.sfx', { kind: 'land', position: _v2.clone(), size: 3000 });
    try {
      ctx.features.shockwave?.spawn({ position: _v2.clone(), tier: 'huge', source: 'mega.panel' });
    } catch {
      /* F02 off */
    }
    ctx.events.emit('collapse.impact', { position: _v2.clone(), energy: 3000 * 3000, size: 3000, kind: 'wonder' });
    ctx.events.emit('bigMoment', { position: _v2.clone(), score: 2.6, kind: 'mega.panel', radius: 1600 });
    ctx.events.emit('mega.panel', { phase: 'land', ax: P.ax, az: P.az, nx: P.nx * s, nz: P.nz * s, height: P.h });
    const reach = 9000;
    if (dMin < reach) {
      const f = 1 - dMin / reach;
      this.shakes.push({ t: dMin / 343, a: Math.min(1.5, 0.35 + 1.2 * f * f), d: 2.5 });
      ctx.events.emit('vibrate', { pattern: [60, 40, 140] });
    }
    if (dMin < 5000) {
      ctx.game.holdTimeScale(NAME, 0.4);
      this.slowUntil = this.clock + 1.3;
    }
    // the neighbours take the blow (and may follow: dominoes)
    for (const dp of [-1, 1]) {
      const nb = this.walls.recs.get(`${P.f}.${P.k}.${P.p + dp}`);
      if (nb && nb.exists && nb.state === ST.standing) this.walls.hurt(nb, MC.hp * MC.neighbourShare, P.ax - P.nx * s * 50, P.az - P.nz * s * 50);
    }
  }

  // ─────────────────────────────── commands helpers ───────────────────────────────

  focusAbs(): { x: number; y: number; z: number } {
    const f = this.ctx.control?.active?.focus ?? this.ctx.engine.camera.position;
    const o = this.ctx.origin.offset;
    return { x: f.x + o.x, y: f.y, z: f.z + o.z };
  }

  /** Where to search: the focus when in / near the wastes, else the nearest B19 site. */
  searchFrom(): { x: number; z: number; far: boolean } | null {
    const p = this.focusAbs();
    if (this.walls.isMega(p.x, p.z) || this.near) return { x: p.x, z: p.z, far: false };
    const s = this.ctx.terrain?.findBiome?.(NAME, p.x, p.z);
    return s ? { x: s.ax, z: s.az, far: true } : null;
  }

  status(): Record<string, unknown> {
    return {
      near: this.near,
      active: this.walls.isActive,
      walls: { ...this.walls.stats, broken: this.walls.broken.size, view: Math.round(this.walls.view) },
      sirens: this.sirens.status(),
      crawlers: this.crawlers.status(),
      arcologies: { ...this.arcologies.stats },
      show: { ...this.stats },
    };
  }

  dispose(): void {
    for (const f of this.offs) f();
    this.offs.length = 0;
    if (this.slowUntil > 0) this.ctx.game.holdTimeScale(NAME, null);
    this.walls.dispose();
    this.sirens.dispose();
    this.crawlers.dispose();
    this.arcologies.dispose();
    this.dust.dispose();
    this.sound.dispose();
    this.proxy.removeFromParent();
  }
}

let sys: MegaSystem | null = null;
registerFeature({ name: NAME, ids: ['B19'], slot: 'postVehicle', order: 8, create: (ctx) => (sys = new MegaSystem(ctx)) });

// ─────────────────────────────── helpers ───────────────────────────────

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
  if (w.includes('jumbo')) return ' as plane.jumbo';
  if (w.includes('wraith')) return ' as plane.wraith';
  if (w.includes('viper') || w.includes('jet')) return ' as plane.viper';
  if (w.includes('hammerhead')) return ' as plane.hammerhead';
  return '';
}

const isAir = (w: string[]) => w.includes('air') || w.some((x) => x === 'viper' || x === 'jet' || x === 'wraith' || x === 'jumbo' || x === 'hammerhead' || x === 'plane');

/** Teleport to an ABSOLUTE point (air: agl + heading [+ speed]; ground: alt ground). */
function go(ctx: GameContext, x: number, z: number, heading: number, w: string[], defAgl: number, ground: boolean): string {
  const agl = numAfter(w, 'agl');
  const speed = numAfter(w, 'speed');
  const as = vehicleOf(w);
  const spd = Number.isFinite(speed) ? speed : as.includes('plane') && !ground ? 200 : 0;
  return ctx.commands.exec(`teleport at ${Math.round(x)} ${Math.round(z)} ${ground ? 'alt ground' : `agl ${Math.round(Number.isFinite(agl) ? agl : defAgl)}`} heading ${Math.round(heading)}${spd > 0 ? ` speed ${Math.round(spd)}` : ''}${as}`);
}

/** The nearest standing panel to the focus, or (far away) to the nearest B19 site. */
function findPanel(S: MegaSystem): { r: PanelRec; far: boolean } | null {
  const from = S.searchFrom();
  if (!from) return null;
  const r = S.walls.nearestPanel(from.x, from.z, from.far ? 26000 : 30000);
  return r ? { r, far: from.far } : null;
}

/** Which face of panel r the point is on (+1 / −1 along its normal). */
function faceOf(r: PanelRec, x: number, z: number): number {
  return (x - r.P.ax) * r.P.nx + (z - r.P.az) * r.P.nz >= 0 ? 1 : -1;
}

// ─────────────────────────────── wall go ───────────────────────────────

const DOC_WALL = 'wall go [air|gate|tower] [viper|car] [agl N] [speed S] — the nearest great wall of the Megastructure wastes (B19): ground = on the apron 180 m from the face, facing it · air = 700 m off the face at 900 m, flying along it (the top 2 km above you, the wall to the horizon) · gate = in front of the nearest wall gate · tower = a junction tower (4 km) from 2.5 km out';

function wallCommand(w: string[], ctx: GameContext): string {
  const S = sys;
  if (!S) return 'error: the wastes are not running';
  if (w[0] === 'go') w = w.slice(1);
  const p = S.focusAbs();
  if (w.includes('gate')) {
    const from = S.searchFrom();
    if (!from) return 'error: no Megastructure wastes within reach (biome go mega)';
    const g = S.walls.gatesNear(from.x, from.z, 9000)[0];
    if (!g) return 'error: no wall gate within 9 km';
    const P = g.r.P;
    const sd = from.far ? 1 : faceOf(g.r, p.x, p.z);
    const gx = P.ax + P.dx * g.s;
    const gz = P.az + P.dz * g.s;
    const back = isAir(w) ? 1500 : 240;
    const rep = go(ctx, gx + P.nx * sd * back, gz + P.nz * sd * back, deg(-P.nx * sd, -P.nz * sd), w, 120, !isAir(w));
    if (rep.startsWith('error')) return rep;
    return `🚪 a wall gate ${Math.round(g.w)} × ${WALL.gateH} m in a ${Math.round(P.h)} m wall, ${back} m ahead · drive through (or 'panel drop nearest')`;
  }
  if (w.includes('tower') || w.includes('junction')) {
    const from = S.searchFrom();
    if (!from) return 'error: no Megastructure wastes within reach (biome go mega)';
    const t = nearestTower(S, from.x, from.z, 40000);
    if (!t) return 'error: no junction tower within 40 km';
    let dx = (from.far ? t.ax + 1 : p.x) - t.ax;
    let dz = (from.far ? t.az + 1 : p.z) - t.az;
    const l = Math.max(1, len2(dx, dz));
    dx /= l;
    dz /= l;
    const rep = go(ctx, t.ax + dx * 2500, t.az + dz * 2500, deg(-dx, -dz), w, 1500, false);
    if (rep.startsWith('error')) return rep;
    return `🗼 a junction tower: ${WALL.towerH / 1000} km of concrete where two great walls cross`;
  }
  const f = findPanel(S);
  if (!f) return 'error: no great wall found (the Megastructure wastes are ring 3, south-west: biome go mega)';
  const r = f.r;
  const P = r.P;
  const sd = f.far ? 1 : faceOf(r, p.x, p.z);
  // along the wall: the direction with more wall ahead (the cheaper guess: away from the stump side)
  const dirS = S.walls.recs.get(`${P.f}.${P.k}.${P.p + 1}`)?.exists === false ? -1 : 1;
  if (isAir(w)) {
    const off = WALL.thick / 2 + 700;
    const hd = deg(P.dx * dirS - P.nx * sd * 0.05, P.dz * dirS - P.nz * sd * 0.05);
    const rep = go(ctx, P.ax + P.nx * sd * off, P.az + P.nz * sd * off, hd, w, 900, false);
    if (rep.startsWith('error')) return rep;
    return `🧱 the Long Wall: ${Math.round(P.h)} m of concrete, ${WALL.thick} m thick, running ${Math.round(deg(P.dx * dirS, P.dz * dirS))}° for tens of km · wall heading ${Math.round(deg(P.dx * dirS, P.dz * dirS))} · 'panel drop nearest' to breach it`;
  }
  const off = WALL.thick / 2 + 180;
  const rep = go(ctx, P.ax + P.nx * sd * off, P.az + P.nz * sd * off, deg(-P.nx * sd, -P.nz * sd), w, 2, true);
  if (rep.startsWith('error')) return rep;
  return `🧱 at the foot of a great wall: ${Math.round(P.h)} m straight up, buttresses every 2 km · 'panel drop nearest' (or bunker busters at its base)`;
}

const towerJ: WallJunction[] = [];
function nearestTower(S: MegaSystem, ax: number, az: number, max: number): WallJunction | null {
  junctionsInRect(CONFIG.game.seed, ax - max, az - max, ax + max, az + max, towerJ);
  towerJ.sort((a, b) => len2(a.ax - ax, a.az - az) - len2(b.ax - ax, b.az - az));
  for (const j of towerJ) if (S.walls.isMega(j.ax, j.az)) return j;
  return null;
}

// ─────────────────────────────── panel drop ───────────────────────────────

const DOC_PANEL = 'panel drop [nearest] [toward] (also `wallpanel drop` / `breach`) — the nearest standing wall panel (≤ 30 km) is blown at its base and topples (25 s): away from you, or toward you · sirens race along the wall top, horns boom, searchlights swing to the breach, the slam rolls a dust wall over the plain';

function panelCommand(w: string[], ctx: GameContext): string {
  const S = sys;
  if (!S) return 'error: the wastes are not running';
  if (w[0] === 'drop' || w[0] === 'fall' || w[0] === 'topple' || w[0] === 'blow') w = w.slice(1);
  if (!S.walls.isActive) S.walls.setActive(true);
  const cam = ctx.engine.camera.position;
  const o = ctx.origin.offset;
  const cx = cam.x + o.x;
  const cz = cam.z + o.z;
  const r = S.walls.nearestPanel(cx, cz, 30000);
  if (!r) return 'error: no standing wall panel within 30 km (wall go air first)';
  const away = faceOf(r, cx, cz) * -1;
  const side = w.includes('toward') || w.includes('towards') || w.includes('me') ? -away : away;
  // the bunker busters: a row of blasts at the base on the far side from the fall
  const P = r.P;
  for (let i = 0; i < 3; i++) {
    const a = (i - 1) * 150;
    _v.set(P.ax + P.dx * a - P.nx * side * (WALL.thick / 2 + 12) - o.x, r.yc + 18, P.az + P.dz * a - P.nz * side * (WALL.thick / 2 + 12) - o.z);
    try {
      ctx.fx.blast?.({ position: _v.clone(), tier: 'huge', damage: false, legacy: true, source: 'mega.panel', chunks: i === 1 });
    } catch {
      /* F01 off */
    }
  }
  if (!S.walls.fall(r, side)) return 'error: two panels are already falling: wait for the slam';
  const d = len2(P.ax - cx, P.az - cz);
  return `🚨 panel breached ${(d / 1000).toFixed(1)} km away: ${Math.round(P.h)} m of concrete tips ${side === away ? 'away from' : 'toward'} you, ${MC.fallTime} s to the ground · sirens run ${MC.sirenReach / 1000} km both ways`;
}

// ─────────────────────────────── giants: arcology / monolith ───────────────────────────────

function giantGo(w: string[], ctx: GameContext, kinds: string[], label: string): string {
  const S = sys;
  if (!S) return 'error: the wastes are not running';
  const from = S.searchFrom();
  if (!from) return 'error: no Megastructure wastes within reach (biome go mega)';
  const gi = ctx.terrain.giants;
  if (!gi) return 'error: W04 giants are off';
  try {
    gi.ensureAround(from.x, from.z);
  } catch {
    /* sync search */
  }
  const list = gi.list(80, from.x, from.z).filter((g) => kinds.includes(g.kind) && g.state === 'standing');
  const g = list[0];
  if (!g) return `error: no ${label} found near the wastes`;
  const p = S.focusAbs();
  let dx = (from.far ? g.ax + 1 : p.x) - g.ax;
  let dz = (from.far ? g.az + 1 : p.z) - g.az;
  const l = Math.max(1, len2(dx, dz));
  dx /= l;
  dz /= l;
  const air = isAir(w) || g.height > 600;
  const back = air ? g.radius + Math.max(1800, g.height * 1.4) : g.radius + 260;
  const rep = go(ctx, g.ax + dx * back, g.az + dz * back, deg(-dx, -dz), w, Math.round(g.height * 0.45), !air);
  if (rep.startsWith('error')) return rep;
  return `${label === 'arcology' ? '🏛️' : '⬛'} ${label === 'arcology' ? 'an arcology' : 'a monolith'}: ${Math.round(g.height)} m${g.kind === 'megaSlabWide' ? ', hovering above the plain (listen: it hums)' : ''} · giant id ${g.id}`;
}

// ─────────────────────────────── the mega command ───────────────────────────────

const DOC_MEGA = 'mega [status | go [air|car] | restore] — B19 Megastructure wastes: status, the biome (south-west, ring 3), every broken panel standing again';

function megaCommand(args: string[], ctx: GameContext): string {
  const S = sys;
  if (!S) return 'error: the wastes are not running';
  const sub = args[0] ?? 'status';
  const w = args.slice(1);
  if (sub === 'status' || sub === 'info') return JSON.stringify(S.status());
  if (sub === 'go' || sub === 'goto') {
    const p = S.focusAbs();
    const site = ctx.terrain?.findBiome?.(NAME, p.x, p.z);
    if (!site) return 'error: no Megastructure wastes within reach';
    const rep = go(ctx, site.ax, site.az, 240, w, 600, w.includes('ground') || w.includes('car'));
    if (rep.startsWith('error')) return rep;
    return `🏗️ Megastructure wastes · ${Math.round(len2(site.ax - p.x, site.az - p.z) / 1000)} km away · ${rep}`;
  }
  if (sub === 'wall') return wallCommand(w, ctx);
  if (sub === 'panel') return panelCommand(w, ctx);
  if (sub === 'crawler') return S.crawlers.command(w);
  if (sub === 'arcology') return arcologyCommand(w, ctx);
  if (sub === 'monolith') return giantGo(w, ctx, ['megaSlab', 'megaSlabWide'], 'monolith');
  if (sub === 'restore') {
    S.walls.restore();
    S.crawlers.restore();
    S.arcologies.restore();
    return '🧱 every wall panel stands again, the crawlers are dead again';
  }
  return `error: mega ${sub}? (${DOC_MEGA})`;
}

registerAgentCommand('mega', (a, _r, ctx) => megaCommand(a, ctx), DOC_MEGA, { feature: NAME, aliases: ['megastructure', 'wastes'] });
registerAgentCommand('wall', (a, _r, ctx) => wallCommand(a, ctx), DOC_WALL, { feature: NAME, aliases: ['greatwall', 'longwall'] });
// `panel drop …` reaches this through a T4 hook in src/agent/Agent.ts (`panel` is a built-in word: the debug panel)
registerAgentCommand('wallpanel', (a, _r, ctx) => panelCommand(a, ctx), DOC_PANEL, { feature: NAME, aliases: ['breach'] });
function arcologyCommand(a: string[], ctx: GameContext): string {
  const S = sys;
  if (!S) return 'error: the wastes are not running';
  if (a[0] === 'collapse' || a[0] === 'pancake' || a[0] === 'drop') return S.arcologies.collapseNearest(numAfter(a, 'tier'));
  return giantGo(a[0] === 'go' ? a.slice(1) : a, ctx, ['megaArcology', 'megaArcologyTall'], 'arcology');
}
registerAgentCommand('arcology', (a, _r, ctx) => arcologyCommand(a, ctx), 'arcology go [air|car] — the nearest arcology of the Megastructure wastes (a stepped concrete hive 800–2,000 m tall, 8–10 tiers): from the air, or at its foot · arcology collapse [tier N] — the nearest one (≤ 6 km) pancakes tier by tier from tier N (default a third up): the stack rides down, every tier above crushes in turn, dust curtains pour off its faces (a plane crashing into a tier does the same)', { feature: NAME });
registerAgentCommand('monolith', (a, _r, ctx) => giantGo(a[0] === 'go' ? a.slice(1) : a, ctx, ['megaSlab', 'megaSlabWide'], 'monolith'), 'monolith go [air|car] — the nearest black monolith of the Megastructure wastes (250–1,000 m; 1 in 5 hovers and hums)', { feature: NAME });

// key 'wastes': 'mega' is T7's mega ships
registerAgentState('wastes', () =>
  sys
    ? {
        near: sys.near,
        panels: sys.walls.stats.visible,
        instances: sys.walls.stats.instances,
        towers: sys.walls.stats.towers,
        colliders: sys.walls.stats.colliders,
        falling: sys.walls.stats.falling,
        fallen: sys.walls.broken.size,
        beacons: sys.sirens.stats.beacons,
        sirens: sys.sirens.alertActive,
        crawlersAwake: sys.crawlers.stats.woken,
      }
    : null,
);

// ─────────────────────────────── places, targets ───────────────────────────────

let placeCache: { x: number; z: number; list: PlaceDef[] } | null = null;
registerPlace(
  Object.assign((ctx: GameContext): PlaceDef[] => {
    const S = sys;
    if (!S || !ctx.game || !ctx.origin || !ctx.terrain?.findBiome) return [];
    const p = S.focusAbs();
    if (placeCache && len2(placeCache.x - p.x, placeCache.z - p.z) < 10000) return placeCache.list;
    const list: PlaceDef[] = [];
    try {
      const f = findPanel(S);
      if (f) {
        const P = f.r.P;
        const off = WALL.thick / 2 + 700;
        list.push({ id: 'mega.long-wall', name: 'Megastructure wastes · The Long Wall', icon: '🧱', category: 'biome', feature: NAME, ax: P.ax + P.nx * off, az: P.az + P.nz * off, ring: 3, blurb: `A ${Math.round(P.h)} m concrete wall running across the plain for tens of kilometres. Fly along it; bomb its base and a 500 m panel topples.`, arrive: { agl: 900, speed: 0, heading: Math.round(deg(P.dx - P.nx * 0.05, P.dz - P.nz * 0.05)) } });
        const g = S.walls.gatesNear(P.ax, P.az, 6000)[0];
        if (g) {
          const G = g.r.P;
          const gx = G.ax + G.dx * g.s + G.nx * 240;
          const gz = G.az + G.dz * g.s + G.nz * 240;
          list.push({ id: 'mega.wall-gate', name: 'Megastructure wastes · Wall Gate', icon: '🚪', category: 'biome', feature: NAME, ax: gx, az: gz, ring: 3, blurb: 'A 40 × 60 m gate at the foot of a 3 km wall. Drive through it.', arrive: { agl: 3, speed: 0, heading: Math.round(deg(-G.nx, -G.nz)) } });
        }
        const t = nearestTower(S, P.ax, P.az, 30000);
        if (t) list.push({ id: 'mega.junction-tower', name: 'Megastructure wastes · Junction Tower', icon: '🗼', category: 'biome', feature: NAME, ax: t.ax, az: t.az + 2500, ring: 3, blurb: 'A 4 km concrete tower where two great walls cross.', arrive: { agl: 1500, speed: 0, heading: 0 } });
      }
      for (const c of S.crawlers.places()) list.push(c);
    } catch {
      /* no terrain yet */
    }
    placeCache = { x: p.x, z: p.z, list };
    return list;
  }, { feature: NAME }),
);

registerTargetProvider((words, ctx) => {
  const S = sys;
  if (!S || !words.length) return null;
  const w0 = words[0];
  if (w0 === 'wall' || w0 === 'panel' || (w0 === 'long' && words[1] === 'wall')) {
    const f = findPanel(S);
    return f ? { x: f.r.P.ax, z: f.r.P.az, name: 'the Long Wall' } : null;
  }
  if (w0 === 'crawler') {
    const c = S.crawlers.nearestSite();
    return c ? { x: c.ax, z: c.az, name: 'a dead crawler' } : null;
  }
  void ctx;
  return null;
}, NAME);

// ─────────────────────────────── god menu, Codex ───────────────────────────────

const GOD: { id: string; label: string; icon: string; command: string }[] = [
  { id: 'mega.wallAir', label: 'Fly along the Long Wall', icon: '🧱', command: 'wall go air viper speed 260' },
  { id: 'mega.panelDrop', label: 'Breach the nearest wall panel', icon: '🚨', command: 'panel drop nearest' },
  { id: 'mega.gate', label: 'Drive to a wall gate', icon: '🚪', command: 'wall go gate car' },
  { id: 'mega.crawler', label: 'Wake the nearest dead crawler', icon: '🚜', command: 'crawler wake' },
  { id: 'mega.arcology', label: 'Fly to an arcology', icon: '🏛️', command: 'arcology go air' },
  { id: 'mega.arcologyCollapse', label: 'Bring down the nearest arcology', icon: '🏚️', command: 'arcology collapse' },
  { id: 'mega.restore', label: 'Stand every wall panel again', icon: '♻️', command: 'mega restore' },
];
for (const g of GOD) {
  registerGodItem({
    id: g.id,
    tab: 'chaos',
    section: 'Megastructure wastes',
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
  id: 'B19',
  title: 'Megastructure wastes',
  pitch:
    '3 km walls that run for 50 km, dead machines and black monoliths: brutal scale. South-west in the fantasy ring the land turns grey and straight: concrete plains, dead-flat plateaus, square trenches 200 m deep, drained reservoirs and rubble fields under a brutal overcast. Across it run the great walls: concrete 3 km high and 120 m thick, buttressed every 2 km, gated where the roads pass, crossing at 4 km junction towers, their tops blinking with thousands of red lights at night; fly a jet along one and it never ends. Bomb the base of a 500 m panel and it tips over in 25 s, its top edge breaking the sound barrier before the slam rolls a dust wall over the plain; the neighbours crack and lean, and the WALL SIREN wakes: warning beacons race along the wall top both ways at 2 km/s, horns boom across the waste one after another as the sound reaches you, searchlights on the buttresses swing to the breach. Between the walls stand black monoliths (one in five hovers and hums), stepped arcologies with a million dark windows (crash a jumbo into one and its floors pancake, the ziggurat slumping tier by tier in curtains of dust), and the rusting carcasses of colossal crawlers frozen mid-task: hit one in the reactor housing and it wakes, grinding 150 m forward in a shower of sparks and rust, crushing whatever is in front, until its boom collapses and the reactor blows.',
  category: 'World',
  feature: NAME,
  controls: {
    pc: 'No new keys. Tab → Teleport → Biomes → Megastructure wastes, or Places → The Long Wall / Wall Gate / Junction Tower / Dead Crawler. Tab → Chaos → Megastructure wastes → Breach the nearest wall panel, Wake the nearest dead crawler. Bombs at a panel\'s base work too.',
    pad: 'GOD → Teleport → Places → The Long Wall · GOD → Chaos → Megastructure wastes.',
    phone: '☰ GOD → Teleport → Places → The Long Wall · ☰ → Chaos → Megastructure wastes.',
  },
  tryIt: 'time 20:30; wall go air; panel drop nearest',
});
