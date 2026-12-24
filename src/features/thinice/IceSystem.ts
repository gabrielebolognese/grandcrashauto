import * as THREE from 'three';
import type RAPIER from '@dimforge/rapier3d-compat';
import type { CameraOverride, CameraOverridePose, GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import { G, RAPIER as R, groups } from '../../core/Physics';
import { len2 } from '../../core/math';
import { warmMaterials } from '../../core/warm';
import { libMaterial, sharedBasic, sharedStandard } from '../../core/materials';
import { CONFIG } from '../../config';
import { lakesInRect } from '../../terrain/gen/height';
import { lakeBody, newWaterInfo, waterBodiesNear } from '../../terrain/gen/water';
import { applyBuoyancy, type BuoyancyOpts } from '../water/buoyancy';
import type { DamageInput } from '../damage/types';
import type { TruckSystem } from '../trucks/TruckSystem';
import '../../terrain/api';
import { ICE } from './config';
import { ICE_HOOK } from './hook';
import { Sheet, SOLID, CRACKED, BROKEN, type FreezeSpec } from './Sheet';
import { Floes } from './Floes';
import { Dressing } from './Dressing';
import { boomSound, breakSound, freezeSound, pingSound, throughSound } from './sound';
import { Ridges } from './Ridges';
import type { Rink } from './Rink';
import { shaftMaterial, warmGeometry, warmIceMaterial } from './shader';

/** Public API: ctx.features.thinice. */
export interface IThinIce {
  freeze(ax: number, az: number, thickness?: number, o?: { uniform?: boolean; auto?: boolean; pond?: FreezeSpec['pond']; name?: string; key?: string }): string;
  thaw(id: number | 'all'): string;
  sheets(): readonly Sheet[];
  /** A crack storm / blast at ABSOLUTE (ax, az): power 1 = a car bomb. */
  crackAt(ax: number, az: number, power: number): string;
  convoy(): string;
  readonly stats: { sheets: number; tiles: number; cracked: number; broken: number; floes: number; through: number };
  command(raw: string): string;
}

declare module '../../core/events' {
  interface GameEvents {
    'thinice.freeze': { sheet: number; ax: number; az: number; thickness: number; tiles: number };
    'thinice.crack': { sheet: number; position: THREE.Vector3; power: number };
    'thinice.break': { sheet: number; position: THREE.Vector3; floes: number };
    'thinice.through': { sheet: number; position: THREE.Vector3; player: boolean; mass: number };
    /** T6-N05-b: a pressure ridge rose in a ring (LOCAL centre, radius m, segments). */
    'thinice.ridge': { sheet: number; position: THREE.Vector3; radius: number; segments: number };
  }
}

interface Tip {
  sheet: Sheet;
  x: number; // grid (float)
  z: number;
  dx: number;
  dz: number;
  e: number;
  acc: number;
}

interface Sinker {
  handle: number;
  sheet: Sheet;
  t: number;
  pts: THREE.Vector3[];
  vol: number;
}

interface PendingBreak {
  sheet: Sheet;
  tile: number;
  vy: number;
  noFloe: boolean;
  dx: number;
  dz: number;
}

const _p = new THREE.Vector3();
const _p2 = new THREE.Vector3();
const _v3 = new THREE.Vector3();
const _box = new THREE.Box3();
const _t = { x: 0, y: 0, z: 0 };
const _v = { x: 0, y: 0, z: 0 };
const _rot = { x: 0, y: 0, z: 0, w: 1 };
const _abs = { x: 0, z: 0 };
const _m4 = new THREE.Matrix4();
const UP = new THREE.Vector3(0, 1, 0);
const LOAD_FILTER = groups(G.ALL, G.PLAYER | G.PARKED | G.NPC | G.DEBRIS | G.PLANE | G.PROP);
const MAX_LOADS = 48;

export class IceSystem implements FeatureSystem, IThinIce {
  readonly name = 'thinice';
  readonly list: Sheet[] = [];
  readonly floes: Floes;
  readonly ridges: Ridges;
  private dress = new Map<number, Dressing>();
  private tips: Tip[] = [];
  private sinkers: Sinker[] = [];
  private pending: PendingBreak[] = [];
  private rowsDone: number[] = [];
  private building: Sheet | null = null;
  private unsubs: (() => void)[] = [];
  private time = 0;
  private boomT = 0;
  private pingT = 0;
  private sprayT = 0;
  private autoT = 1;
  private known = new Set<string>();
  private through = 0;
  private cracked = 0;
  private broken = 0;
  private wantThick = ICE.thickness;
  // load query scratch
  private loadH: number[] = [];
  private prevVy = new Map<number, number>();
  private shapes = new Map<number, RAPIER.Cuboid>();
  private visit = (c: RAPIER.Collider): boolean => {
    const b = c.parent();
    if (!b) return true;
    const h = b.handle;
    for (let i = 0; i < this.loadH.length; i++) if (this.loadH[i] === h) return true;
    this.loadH.push(h);
    return this.loadH.length < MAX_LOADS;
  };
  private bopts: BuoyancyOpts = { float: 1, drag: 0.8, angDrag: 1.2 };
  private wi = newWaterInfo();
  // under-ice camera
  private under: { sheet: Sheet; t: number; wall: number; hx: number; hz: number; done: boolean } | null = null;
  private murk: HTMLDivElement | null = null;
  private camOv: CameraOverride;
  private shaft: THREE.Mesh | null = null;
  private bigT = 0;
  // phone FREEZE button
  private freezeBtnT = 0;
  private freezeTarget: { ax: number; az: number } | null = null;
  private stillT = 0;
  private scanT = 0;
  /** The FREEZE button is touch-only: desktops never pay for the shore scan. */
  private touch = typeof window !== 'undefined' && ('ontouchstart' in window || (typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches));

  constructor(private ctx: GameContext) {
    this.floes = new Floes(ctx);
    this.ridges = new Ridges(ctx, this.floes);
    const self = this;
    this.camOv = {
      owner: 'thinice.under', blendIn: 0.25, blendOut: 0.3, shake: true, cancellable: false,
      pose(dt: number, out: CameraOverridePose): boolean {
        return self.underPose(dt, out);
      },
      onEnd: () => {
        if (this.under && !this.under.done) this.finishUnder();
      },
    };
  }

  // ─────────────────────────────── lifecycle ───────────────────────────────
  init(): void {
    const ctx = this.ctx;
    this.floes.init();
    const sm = shaftMaterial();
    const sg = new THREE.CylinderGeometry(6, 15, 28, 20, 1, true);
    this.shaft = new THREE.Mesh(sg, sm);
    this.shaft.name = 'thinice.shaft';
    this.shaft.userData.owner = 'thinice';
    this.shaft.visible = false;
    this.shaft.frustumCulled = false;
    this.shaft.renderOrder = 5;
    ctx.engine.scene.add(this.shaft);
    warmMaterials(ctx, [{ material: warmIceMaterial(), geometry: warmGeometry() }, { material: sm }, { material: libMaterial('vc.flat', ctx), instanced: 'color' }, { material: libMaterial('vc.flat', ctx), instanced: true }, { material: libMaterial('vc.flat', ctx) }, { material: sharedBasic({ color: 0xffffff, vertexColors: true }) }, { material: sharedStandard({ color: 0x15161a, roughness: 0.6 }) }]);
    ICE_HOOK.gripAt = (x, y, z, mass) => this.gripAt(x, y, z, mass);
    this.unsubs.push(
      ctx.events.on('damage.hit', (e) => this.onDamage(e.input)),
      ctx.events.on('carReset', () => this.endUnder(false)),
      ctx.events.on('physicsBudget.cleanup', () => {
        this.floes.clear();
        this.ridges.clear();
      }),
    );
  }

  dispose(): void {
    for (const u of this.unsubs) u();
    this.unsubs.length = 0;
    ICE_HOOK.gripAt = null;
    this.ctx.tasks.cancel('thinice');
    for (const s of this.list) this.dropSheet(s);
    this.list.length = 0;
    this.ridges.dispose();
    this.floes.dispose();
    if (this.shaft) {
      this.shaft.removeFromParent();
      this.shaft.geometry.dispose();
      (this.shaft.material as THREE.Material).dispose();
      this.shaft = null;
    }
    this.murk?.remove();
    this.murk = null;
  }

  // ─────────────────────────────── freeze / thaw ───────────────────────────────
  freeze(ax: number, az: number, thickness = this.wantThick, o: { uniform?: boolean; auto?: boolean; pond?: FreezeSpec['pond']; name?: string; key?: string } = {}): string {
    if (this.building) return 'error: a sheet is still freezing, wait a second';
    for (const s of this.list) {
      if (!s.thawing && s.ready && s.tileAtAbs(ax, az) >= 0) {
        s.setThickness(thickness, !!o.uniform);
        return `that water is already frozen: thickness now ${thickness} m`;
      }
    }
    const sheet = new Sheet(this.ctx, { ax, az, thickness, uniform: o.uniform, auto: o.auto, pond: o.pond, name: o.name, key: o.key });
    const err = sheet.begin();
    if (err) return `error: ${err}`;
    if (!o.name) sheet.name = this.nameFor(ax, az, sheet.kind);
    // ≤ maxSheets: the farthest goes (auto sheets first)
    while (this.list.length >= ICE.maxSheets) {
      const f = this.farthest(o.auto);
      if (!f) return 'error: no room for another sheet';
      this.dropSheet(f);
    }
    this.building = sheet;
    this.ctx.events.emit('perf.prewarm', { key: 'thinice' });
    this.ctx.tasks.enqueue('thinice', () => {
      if (!sheet.fillStep(1.6)) return false;
      this.building = null;
      const e = sheet.finish();
      if (e) {
        sheet.failed = e;
        if (!o.auto) this.ctx.events.emit('toast', { text: `❄️ ${e}` });
        return true;
      }
      this.ctx.engine.scene.add(sheet.group);
      sheet.sync();
      this.list.push(sheet);
      const d = new Dressing(this.ctx, sheet);
      d.build();
      if (!sheet.pond) d.addSkaters(ICE.skaters);
      this.dress.set(sheet.id, d);
      if (sheet.key) this.known.add(sheet.key);
      if (!o.auto) {
        freezeSound(this.ctx);
        this.ctx.events.emit('toast', { text: `❄️ ${sheet.name} frozen · ${thickness} m` });
      }
      this.ctx.events.emit('thinice.freeze', { sheet: sheet.id, ax, az, thickness, tiles: sheet.n });
      sheet.grow = o.auto ? 1 : 0;
      return true;
    }, 1);
    return `freezing ${sheet.kind === 'sea' ? 'the sea' : 'the lake'} at ${Math.round(ax)} ${Math.round(az)} (${thickness} m): the ice grows from the shore in ${ICE.growS} s`;
  }

  private nameFor(ax: number, az: number, kind: string): string {
    if (kind === 'pond') return 'Ice pond';
    try {
      const b = waterBodiesNear(ax, az, 600).find((w) => w.kind === 'lake' || w.kind === 'sea');
      if (b) return b.name;
    } catch {
      /* names are optional */
    }
    return kind === 'sea' ? 'Frozen bay' : 'Frozen lake';
  }

  private farthest(preferAuto?: boolean): Sheet | null {
    const f = this.focusAbs();
    let best: Sheet | null = null;
    let bd = -1;
    for (const s of this.list) {
      const c = s.seedAbs;
      const d = len2(c.x - f.x, c.z - f.z) + (s.auto && !preferAuto ? 1e7 : 0);
      if (d > bd) {
        bd = d;
        best = s;
      }
    }
    return best;
  }

  thaw(id: number | 'all'): string {
    let n = 0;
    for (const s of this.list) {
      if (s.thawing || (id !== 'all' && s.id !== id)) continue;
      s.thawing = true;
      s.thawT = 0;
      s.uniforms.uFront.value = 0;
      s.dropColliders();
      this.floes.clear(s);
      n++;
    }
    return n ? `thawing ${n} sheet${n > 1 ? 's' : ''}: everything on it goes for a swim` : 'nothing frozen to thaw';
  }

  private dropSheet(s: Sheet): void {
    const i = this.list.indexOf(s);
    if (i >= 0) this.list.splice(i, 1);
    this.floes.clear(s);
    this.ridges.clear(s);
    this.dress.get(s.id)?.dispose();
    this.dress.delete(s.id);
    for (let k = this.tips.length - 1; k >= 0; k--) if (this.tips[k].sheet === s) this.tips.splice(k, 1);
    for (let k = this.pending.length - 1; k >= 0; k--) if (this.pending[k].sheet === s) this.pending.splice(k, 1);
    for (let k = this.sinkers.length - 1; k >= 0; k--) if (this.sinkers[k].sheet === s) this.sinkers.splice(k, 1);
    if (this.under?.sheet === s) this.endUnder(false);
    this.shapes.delete(s.id);
    s.dispose();
  }

  sheets(): readonly Sheet[] {
    return this.list;
  }

  // ─────────────────────────────── queries ───────────────────────────────
  private focusAbs(): { x: number; z: number } {
    const f = this.ctx.control.active.focus ?? this.ctx.engine.camera.position;
    const o = this.ctx.origin.offset;
    return { x: f.x + o.x, z: f.z + o.z };
  }

  /** The PlayerVehicle hook: grip on ice at a LOCAL contact point. */
  private gripAt(x: number, y: number, z: number, mass: number): number {
    for (const s of this.list) {
      if (!s.ready || s.thawing) continue;
      if (y < s.level - 3 || y > s.top + 0.6) continue;
      if (s.tileAtLocal(x, z) < 0) continue;
      return mass > 6000 ? ICE.gripHeavy : ICE.grip;
    }
    return 0;
  }

  sheetAtLocal(x: number, z: number): Sheet | null {
    for (const s of this.list) if (s.ready && !s.thawing && s.tileAtLocal(x, z) >= 0) return s;
    return null;
  }

  // ─────────────────────────────── physics step ───────────────────────────────
  fixedUpdate(dt: number): void {
    this.time += dt;
    if (!this.list.length) return;
    this.boomT -= dt;
    this.pingT -= dt;
    this.sprayT -= dt;
    for (const s of this.list) {
      if (!s.ready || s.thawing) continue;
      // collider rows first, then the floes of tiles whose row is rebuilt
      this.rowsDone.length = 0;
      s.processRows(2, this.rowsDone);
      if (s.grow > 0.6) this.loads(s, dt);
      this.stepTiles(s, dt);
    }
    this.spawnPending();
    this.stepTips(dt);
    this.floes.fixedUpdate(dt);
    this.stepSinkers(dt);
    this.checkPlayer();
    // watchdog: no camera override (or it got lost) → still come back up after the under-ice time
    if (this.under && !this.under.done && (this.under.wall += dt) > ICE.underS + 1.5) this.finishUnder();
  }

  private shapeFor(s: Sheet): RAPIER.Cuboid {
    let c = this.shapes.get(s.id);
    if (!c) {
      s.boundsLocal(_box);
      c = new R.Cuboid((_box.max.x - _box.min.x) / 2, 6, (_box.max.z - _box.min.z) / 2);
      this.shapes.set(s.id, c);
    }
    return c;
  }

  /** Weight × speed of every dynamic body on the sheet → stress. */
  private loads(s: Sheet, dt: number): void {
    const w = this.ctx.physics.world;
    s.boundsLocal(_box);
    _p.set((_box.min.x + _box.max.x) / 2, s.top + 2, (_box.min.z + _box.max.z) / 2);
    this.loadH.length = 0;
    w.intersectionsWithShape(_p, _rot, this.shapeFor(s), this.visit, undefined, LOAD_FILTER);
    const T = s.tileSize;
    const gAcc = 9.81;
    for (let i = 0; i < this.loadH.length; i++) {
      const h = this.loadH[i];
      if (this.floes.byHandle.has(h)) continue;
      const b = w.getRigidBody(h);
      if (!b || !b.isDynamic() || b.isSleeping()) continue;
      const t = b.translation(_t as RAPIER.Vector);
      const k = s.tileAtLocal(t.x, t.z);
      if (k < 0) continue;
      const v = b.linvel(_v as RAPIER.Vector);
      const dy = t.y - s.top;
      const mass = b.mass();
      // through the ice: below the sheet → sinks
      if (t.y < s.level - 0.4) {
        if (b !== this.ctx.vehicle.chassis) this.addSinker(b, s, mass);
        continue;
      }
      if (s.state[k] === BROKEN) {
        // over open water / a floe: push the floe's edge down (tipping)
        if (dy < 4) this.floes.push(t.x, t.y, t.z, mass, dt);
        continue;
      }
      const prev = this.prevVy.get(h) ?? v.y;
      this.prevVy.set(h, v.y);
      if (dy > 6) continue;
      const cap = s.capacity(k);
      // landing impact: a vertical Δv on the ice = a stress spike
      if (prev < -4 && v.y - prev > 3 && dy < 3) {
        const spike = ICE.impactK * (v.y - prev) * (mass / Math.max(50, cap)) * 10;
        this.stressAround(s, k, spike, 1);
      }
      const vh = len2(v.x, v.z);
      const vc = Math.sqrt(gAcc * Math.max(0.5, s.depth[k]));
      const x = (vh - vc) / (ICE.waveWidth * vc);
      const peak = Math.exp(-x * x);
      const r = (mass / cap) * (1 + ICE.waveK * peak);
      this.load(s, k, r, dt);
      const ti = s.ti[k];
      const tj = s.tj[k];
      const nr = r * ICE.neighbour;
      for (let dj = -1; dj <= 1; dj++) {
        for (let di = -1; di <= 1; di++) {
          if (!di && !dj) continue;
          const n = s.tileAt(ti + di, tj + dj);
          if (n >= 0 && s.state[n] !== BROKEN) this.load(s, n, nr, dt);
        }
      }
      // the flexural wave runs ahead of a load near the critical speed
      if (peak > 0.3 && vh > 3) {
        const ax = Math.round(ti + (v.x / vh) * 2);
        const az = Math.round(tj + (v.z / vh) * 2);
        const n = s.tileAt(ax, az);
        if (n >= 0 && s.state[n] !== BROKEN) this.load(s, n, r * 0.6 * peak, dt);
      }
      // ice spray fan behind fast things (a jumbo sliding a kilometre)
      if (vh > 22 && dy < 3 && this.sprayT <= 0) {
        this.sprayT = 0.05;
        _p2.set(t.x - (v.x / vh) * 3, s.top + 0.2, t.z - (v.z / vh) * 3);
        this.ctx.fx.dust(_p2, Math.min(1.5, vh / 40) * (mass > 20000 ? 2 : 1), 0xeef6ff);
        if (mass > 20000) this.ctx.fx.sparks(_p2, UP, 0.6);
      }
      void T;
    }
  }

  private load(s: Sheet, k: number, r: number, dt: number): void {
    if (r <= s.stress[k]) return;
    s.stress[k] += (r - s.stress[k]) * Math.min(1, ICE.riseRate * dt);
    s.activate(k);
  }

  /** A spike (impacts, blasts) on a tile and its ring. */
  private stressAround(s: Sheet, k: number, v: number, rTiles: number): void {
    const ti = s.ti[k];
    const tj = s.tj[k];
    const R = Math.ceil(rTiles);
    for (let dj = -R; dj <= R; dj++) {
      for (let di = -R; di <= R; di++) {
        const n = s.tileAt(ti + di, tj + dj);
        if (n < 0 || s.state[n] === BROKEN) continue;
        const d = Math.sqrt(di * di + dj * dj);
        if (d > rTiles + 0.5) continue;
        s.stress[n] += v / (1 + d * d);
        s.activate(n);
      }
    }
  }

  /** Active tiles: decay, crack seeds, breaks. */
  private stepTiles(s: Sheet, dt: number): void {
    const L = s.activeList;
    for (let i = L.length - 1; i >= 0; i--) {
      const k = L[i];
      if (s.state[k] === BROKEN) {
        s.active[k] = 0;
        L[i] = L[L.length - 1];
        L.pop();
        continue;
      }
      const st = s.stress[k];
      if (s.state[k] === SOLID && st > ICE.crackAt) this.seedCrack(s, k, st);
      else if (s.state[k] === CRACKED && st > ICE.breakAt && s.crack[k] > 0.3) {
        this.breakTile(s, k, 0, false, 0, 0);
        continue;
      }
      s.stress[k] = Math.max(0, st - ICE.decay * dt);
      if (s.stress[k] < 0.01) {
        s.active[k] = 0;
        L[i] = L[L.length - 1];
        L.pop();
      }
    }
  }

  private worldOf(s: Sheet, k: number, out: THREE.Vector3): THREE.Vector3 {
    s.centreAbs(k, _abs);
    const o = this.ctx.origin.offset;
    return out.set(_abs.x - o.x, s.top, _abs.z - o.z);
  }

  private seedCrack(s: Sheet, k: number, st: number): void {
    s.state[k] = CRACKED;
    s.crack[k] = Math.max(s.crack[k], 0.45);
    s.touchCrack(k);
    this.cracked++;
    const p = this.worldOf(s, k, _p);
    if (this.boomT <= 0) {
      this.boomT = 0.18;
      boomSound(this.ctx, p, 0.5 + st * 0.5);
      this.ctx.cameraRig.shake(0.12, 0.4);
    }
    this.ctx.fx.dust(p, 0.5, 0xf2f8ff);
    this.ctx.events.emit('thinice.crack', { sheet: s.id, position: p, power: st });
    // two tips racing away in opposite directions
    const a = Math.random() * Math.PI * 2;
    const e = ICE.crackReach * (0.6 + Math.min(2, st));
    this.addTip(s, k, Math.cos(a), Math.sin(a), e);
    this.addTip(s, k, -Math.cos(a), -Math.sin(a), e);
  }

  private addTip(s: Sheet, k: number, dx: number, dz: number, e: number): void {
    if (this.tips.length >= ICE.maxTips) return;
    this.tips.push({ sheet: s, x: s.ti[k], z: s.tj[k], dx, dz, e, acc: 0 });
  }

  private stepTips(dt: number): void {
    for (let i = this.tips.length - 1; i >= 0; i--) {
      const tp = this.tips[i];
      const s = tp.sheet;
      tp.acc += (ICE.crackSpeed * dt) / s.tileSize;
      let dead = false;
      while (tp.acc >= 1 && !dead) {
        tp.acc -= 1;
        // wander a little
        const j = (Math.random() - 0.5) * 0.7;
        const c = Math.cos(j);
        const sn = Math.sin(j);
        const ndx = tp.dx * c - tp.dz * sn;
        tp.dz = tp.dx * sn + tp.dz * c;
        tp.dx = ndx;
        tp.x += tp.dx;
        tp.z += tp.dz;
        const k = s.tileAt(Math.round(tp.x), Math.round(tp.z));
        if (k < 0 || s.state[k] === BROKEN) {
          dead = true;
          break;
        }
        s.crack[k] = Math.min(1, s.crack[k] + 0.35);
        s.stress[k] += 0.12;
        if (s.state[k] === SOLID) {
          s.state[k] = CRACKED;
          this.cracked++;
        }
        s.activate(k);
        s.touchCrack(k);
        tp.e -= s.stress[k] < 0.3 ? 1.6 : 0.6;
        if (tp.e <= 0) dead = true;
        else if (Math.random() < ICE.branch && this.tips.length < ICE.maxTips) {
          const b = (Math.random() < 0.5 ? 1 : -1) * (0.5 + Math.random() * 0.5);
          this.tips.push({ sheet: s, x: tp.x, z: tp.z, dx: tp.dx * Math.cos(b) - tp.dz * Math.sin(b), dz: tp.dx * Math.sin(b) + tp.dz * Math.cos(b), e: tp.e * 0.5, acc: 0 });
          tp.e *= 0.7;
        }
        if (this.pingT <= 0) {
          this.pingT = 0.09;
          pingSound(this.ctx, this.worldOf(s, k, _p));
        }
      }
      if (dead) {
        this.tips[i] = this.tips[this.tips.length - 1];
        this.tips.pop();
      }
    }
  }

  /** A tile goes: colliders of its row rebuild (queued), floes spawn after that. */
  private breakTile(s: Sheet, k: number, vy: number, noFloe: boolean, dx: number, dz: number): void {
    if (s.state[k] === BROKEN) return;
    s.state[k] = BROKEN;
    s.stress[k] = 0;
    s.brokeAt[k] = this.time;
    s.writeTile(k);
    s.queueRow(s.tj[k]);
    this.broken++;
    this.pending.push({ sheet: s, tile: k, vy, noFloe, dx, dz });
    // the neighbours feel it (cascades)
    const ti = s.ti[k];
    const tj = s.tj[k];
    for (let q = 0; q < 4; q++) {
      const n = s.tileAt(ti + (q === 0 ? 1 : q === 1 ? -1 : 0), tj + (q === 2 ? 1 : q === 3 ? -1 : 0));
      if (n < 0 || s.state[n] === BROKEN) continue;
      s.stress[n] += 0.22;
      s.crack[n] = Math.min(1, s.crack[n] + 0.25);
      if (s.state[n] === SOLID) s.state[n] = CRACKED;
      s.activate(n);
      s.touchCrack(n);
    }
  }

  private spawnPending(): void {
    let fx = 0;
    for (let i = this.pending.length - 1; i >= 0; i--) {
      const pb = this.pending[i];
      const s = pb.sheet;
      if (s.isRowPending(s.tj[pb.tile])) continue;
      this.pending[i] = this.pending[this.pending.length - 1];
      this.pending.pop();
      const made = this.floes.spawnTile(s, pb.tile, pb.vy, pb.noFloe, pb.dx, pb.dz);
      const p = this.worldOf(s, pb.tile, _p);
      if (fx++ < 3) {
        breakSound(this.ctx, p, 0.6 + (s.thick[pb.tile] > 1 ? 0.6 : 0));
        _p2.copy(p).setY(s.level);
        this.ctx.fx.splash?.({ position: _p2, velocity: _v3.set(0, 3 + Math.abs(pb.vy) * 0.4, 0), size: 3 + s.tileSize * 0.15 });
        this.ctx.fx.dust(p, 0.9, 0xf2f8ff);
      }
      this.ctx.events.emit('thinice.break', { sheet: s.id, position: p, floes: made });
    }
  }

  // ─────────────────────────────── through the ice ───────────────────────────────
  private addSinker(b: RAPIER.RigidBody, s: Sheet, mass: number): void {
    const h = b.handle;
    for (const k of this.sinkers) if (k.handle === h) return;
    if (this.sinkers.length >= 12) return;
    const r = Math.max(0.8, Math.cbrt(mass / 900));
    const pts = [new THREE.Vector3(r, 0, r), new THREE.Vector3(-r, 0, r), new THREE.Vector3(r, 0, -r), new THREE.Vector3(-r, 0, -r)];
    this.sinkers.push({ handle: h, sheet: s, t: 0, pts, vol: mass / 1000 });
    this.through++;
    const t = b.translation(_t as RAPIER.Vector);
    _p.set(t.x, s.level, t.z);
    this.ctx.fx.splash?.({ position: _p, velocity: _v3.set(0, 4, 0), size: 2 + Math.cbrt(mass / 1000) * 1.6 });
    this.ctx.events.emit('thinice.through', { sheet: s.id, position: _p, player: false, mass });
    if (mass > 15000 && this.time - this.bigT > 5) {
      // a truck / a jumbo punching through: a slow-mo burst of white
      this.bigT = this.time;
      this.ctx.game.slowMo(0.4, 1.6);
      this.ctx.cameraRig.shake(0.5, 0.8);
      this.ctx.fx.dust(_p.setY(s.top + 0.5), 2.5, 0xf4faff);
      this.ctx.fx.splash?.({ position: _p.setY(s.level), velocity: _v3.set(0, 9, 0), size: 8 + Math.cbrt(mass / 1000) });
      boomSound(this.ctx, _p, 1.5);
      throughSound(this.ctx, _p, mass);
      this.ctx.events.emit('bigMoment', { position: _p.clone(), score: Math.min(2, mass / 30000), kind: 'thinice.through', radius: 20 });
    }
  }

  private stepSinkers(dt: number): void {
    const w = this.ctx.physics.world;
    for (let i = this.sinkers.length - 1; i >= 0; i--) {
      const k = this.sinkers[i];
      k.t += dt;
      const b = w.getRigidBody(k.handle);
      if (!b || k.t > 25) {
        this.sinkers.splice(i, 1);
        continue;
      }
      if (!b.isDynamic()) continue;
      const S = ICE.sinkS;
      const s = k.sheet;
      this.bopts.float = k.t < S * 0.4 ? 1.05 - k.t * 0.05 : Math.max(0.3, 0.85 - (k.t - S * 0.4) * 0.1);
      if (s.pond) {
        const I = this.wi;
        I.kind = 'lake';
        I.level = s.level;
        I.depth = 5;
        I.flowX = I.flowZ = 0;
        this.bopts.info = I;
      } else this.bopts.info = undefined;
      applyBuoyancy(b, k.pts, k.vol, dt, this.bopts);
      if (Math.random() < dt * 4) {
        const t = b.translation(_t as RAPIER.Vector);
        _p.set(t.x + (Math.random() - 0.5) * 2, s.level, t.z + (Math.random() - 0.5) * 2);
        this.ctx.fx.bubbles?.(_p, 1);
      }
    }
  }

  /** The player car went through → the under-ice camera. */
  private checkPlayer(): void {
    if (this.under) return;
    const v = this.ctx.vehicle;
    const b = v?.chassis;
    if (!v?.active || !b || (this.ctx.game.mode ?? 'car') !== 'car' || this.ctx.game.state !== 'driving') return;
    const t = b.translation(_t as RAPIER.Vector);
    for (const s of this.list) {
      if (!s.ready || s.thawing) continue;
      if (t.y > s.level - 0.6 || t.y < s.level - 40) continue;
      if (s.tileAtLocal(t.x, t.z) < 0) continue;
      const o = this.ctx.origin.offset;
      this.under = { sheet: s, t: 0, wall: 0, hx: t.x + o.x, hz: t.z + o.z, done: false };
      this.through++;
      _p.set(t.x, s.level, t.z);
      this.ctx.fx.splash?.({ position: _p, velocity: _v3.set(0, 6, 0), size: 6 });
      throughSound(this.ctx, _p, b.mass());
      this.ctx.events.emit('thinice.through', { sheet: s.id, position: _p, player: true, mass: b.mass() });
      this.ctx.cameraRig.setOverride?.(this.camOv);
      this.ctx.ui.setCinematic('thinice', true);
      this.ctx.game.slowMo(0.45, 1.2);
      this.showMurk(true);
      return;
    }
  }

  private underPose(dt: number, out: CameraOverridePose): boolean {
    const u = this.under;
    if (!u || u.done) return false;
    u.t += dt;
    const v = this.ctx.vehicle;
    const s = u.sheet;
    const c = v.state.position;
    const a = u.t * 0.35 + 0.6;
    const r = 7.5;
    const k = s.tileAtLocal(c.x, c.z);
    const bottom = s.level - (k >= 0 ? s.depth[k] : 6) + 0.8;
    const y = Math.max(bottom, Math.min(s.level - 1.2, c.y - 2.8));
    out.pos.set(c.x + Math.cos(a) * r, y, c.z + Math.sin(a) * r);
    // look up past the car at the cracked ceiling and the hole
    _p.set(c.x, s.level + 2, c.z);
    _m4.lookAt(out.pos, _p, UP);
    out.quat.setFromRotationMatrix(_m4);
    out.fov = 72;
    if (this.shaft) {
      const o = this.ctx.origin.offset;
      this.shaft.visible = true;
      this.shaft.position.set(u.hx - o.x, s.level - 14, u.hz - o.z);
    }
    if (Math.random() < dt * 5) {
      _p2.set(c.x + (Math.random() - 0.5) * 2, c.y + 0.5, c.z + (Math.random() - 0.5) * 2);
      this.ctx.fx.bubbles?.(_p2, 0.8);
    }
    if (u.t >= ICE.underS) {
      this.finishUnder();
      return false;
    }
    return true;
  }

  /** 6 s are up: back on solid ice next to the hole, with a splash. */
  private finishUnder(): void {
    const u = this.under;
    if (!u || u.done) return;
    u.done = true;
    const s = u.sheet;
    const ctx = this.ctx;
    let fired = false;
    const back = (): void => {
      if (fired) return;
      fired = true;
      const k = this.nearestSolid(s, u.hx, u.hz);
      const o = ctx.origin.offset;
      if (k >= 0 && ctx.vehicle.active && ctx.game.state === 'driving') {
        s.centreAbs(k, _abs);
        const yaw = Math.atan2(_abs.x - u.hx, _abs.z - u.hz);
        ctx.vehicle.reset({ position: { x: _abs.x - o.x, y: s.top + 0.9, z: _abs.z - o.z }, yaw });
        ctx.cameraRig.snap();
        ctx.events.emit('carReset', { position: ctx.vehicle.state.position, yaw, keepScene: true }); // T4 hook (FR-0019)
        _p.set(u.hx - o.x, s.level, u.hz - o.z);
        ctx.fx.splash?.({ position: _p, velocity: _v3.set(0, 7, 0), size: 5 });
      } else ctx.game.requestReset({ keepScene: true }); // T4 hook (FR-0019)
      this.endUnder(true);
    };
    ctx.ui.fade(back);
    window.setTimeout(back, 1500); // never stay under if the fade callback is lost
  }

  private endUnder(fromFinish: boolean): void {
    if (!this.under) return;
    const u = this.under;
    this.under = null;
    u.done = true;
    if (!fromFinish && this.ctx.cameraRig.override === this.camOv) this.ctx.cameraRig.setOverride?.(null, 0);
    else if (fromFinish) this.ctx.cameraRig.setOverride?.(null, 0);
    this.ctx.ui.setCinematic('thinice', false);
    this.showMurk(false);
    if (this.shaft) this.shaft.visible = false;
  }

  private nearestSolid(s: Sheet, ax: number, az: number): number {
    const T = s.tileSize;
    const ci = Math.floor((ax - s.ax0) / T);
    const cj = Math.floor((az - s.az0) / T);
    for (let r = 1; r < 30; r++) {
      let best = -1;
      let bd = Infinity;
      for (let dj = -r; dj <= r; dj++) {
        for (let di = -r; di <= r; di++) {
          if (Math.max(Math.abs(di), Math.abs(dj)) !== r) continue;
          const k = s.tileAt(ci + di, cj + dj);
          if (k < 0 || s.state[k] === BROKEN || s.crack[k] > 0.7) continue;
          const d = di * di + dj * dj;
          if (d < bd) {
            bd = d;
            best = k;
          }
        }
      }
      if (best >= 0) return best;
    }
    return -1;
  }

  private showMurk(on: boolean): void {
    if (on && !this.murk) {
      const d = document.createElement('div');
      d.className = 'keep';
      d.style.cssText =
        'position:fixed;inset:0;pointer-events:none;z-index:5;opacity:0;transition:opacity .6s;' +
        'background:radial-gradient(ellipse at 50% 20%,rgba(120,200,230,.12) 0%,rgba(10,50,70,.45) 55%,rgba(0,10,20,.85) 100%);';
      document.body.appendChild(d);
      this.murk = d;
    }
    if (this.murk) this.murk.style.opacity = on ? '1' : '0';
  }

  // ─────────────────────────────── blasts ───────────────────────────────
  private onDamage(inp: Readonly<DamageInput>): void {
    if (!this.list.length || inp.source?.startsWith('thinice')) return;
    const p = inp.position;
    const kindK = inp.kind === 'explosion' ? 1 : inp.kind === 'beam' ? 0.6 : inp.kind === 'impact' ? 0.35 : inp.kind === 'crush' || inp.kind === 'shake' ? 0.5 : inp.kind === 'bullet' ? 0.08 : 0.15;
    if (kindK <= 0.15 && inp.kind !== 'bullet') return;
    for (const s of this.list) {
      if (!s.ready || s.thawing) continue;
      const r = Math.max(2, inp.radius);
      if (p.y > s.top + r + 4 || p.y < s.level - r - 4) continue;
      s.boundsLocal(_box);
      if (p.x < _box.min.x - r || p.x > _box.max.x + r || p.z < _box.min.z - r || p.z > _box.max.z + r) continue;
      this.blastSheet(s, p.x, p.z, r, Math.max(1, inp.impulse) * kindK * ICE.blastK / 10, inp.kind === 'bullet');
    }
  }

  /** stress ∝ power / r², a hole of holeK × radius, floes thrown, a ring of cracks. LOCAL centre. */
  private blastSheet(s: Sheet, x: number, z: number, r: number, power: number, small: boolean): void {
    const T = s.tileSize;
    const o = this.ctx.origin.offset;
    const ax = x + o.x;
    const az = z + o.z;
    const ci = Math.floor((ax - s.ax0) / T);
    const cj = Math.floor((az - s.az0) / T);
    const reach = Math.ceil((small ? T : r * 1.6) / T);
    const hole = small ? 0 : ICE.holeK * r;
    const soft = 0.3 * r + 8;
    let seeds = 0;
    for (let dj = -reach; dj <= reach; dj++) {
      for (let di = -reach; di <= reach; di++) {
        const k = s.tileAt(ci + di, cj + dj);
        if (k < 0 || s.state[k] === BROKEN) continue;
        s.centreAbs(k, _abs);
        const dx = _abs.x - ax;
        const dz = _abs.z - az;
        const d = Math.sqrt(dx * dx + dz * dz);
        if (d > r * 1.6 + T) continue;
        const th = s.thick[k] / 0.5;
        const add = (power / (th * th)) / (1 + (d / soft) * (d / soft));
        if (d < hole + T * 0.5 && add > 0.8) {
          // the core: open water, ice thrown up as debris
          this.breakTile(s, k, 0, true, 0, 0);
          if (seeds++ < 6) {
            _p.set(_abs.x - o.x, s.top, _abs.z - o.z);
            this.ctx.damage?.debris.burst(_p, { count: 6, size: Math.min(1.2, 0.3 + s.thick[k]), look: 'ice', speed: 10 + power * 2 });
          }
          continue;
        }
        s.stress[k] += add;
        if (add > 0.3) s.crack[k] = Math.min(1, s.crack[k] + add * 0.6);
        if (s.stress[k] > ICE.breakAt * 1.2 && add > 0.6) {
          const kick = Math.min(14, (power * 3) / (1 + d / soft));
          this.breakTile(s, k, kick, false, d > 0 ? dx / d : 0, d > 0 ? dz / d : 0);
        } else {
          if (s.state[k] === SOLID && s.stress[k] > ICE.crackAt) this.seedCrack(s, k, s.stress[k]);
          s.activate(k);
          s.touchCrack(k);
        }
      }
    }
    this.dress.get(s.id)?.blast(x, z, Math.max(hole * 2, r * 0.8));
    if (!small) {
      _p.set(x, s.top, z);
      boomSound(this.ctx, _p, 1.4);
      // T6-N05-b: a big one shoves the sheet outward: a pressure ridge piles up in a ring beyond the cracks
      const rr = r * 1.6 + T * 0.25;
      if (power >= ICE.ridgeMin && rr <= ICE.ridgeMaxR) {
        const made = this.ridges.add(s, ax, az, Math.max(18, rr), Math.min(2, power / ICE.ridgeMin - 0.5));
        if (made) this.ctx.events.emit('thinice.ridge', { sheet: s.id, position: _p.clone(), radius: rr, segments: made });
      }
    }
  }

  crackAt(ax: number, az: number, power: number): string {
    const o = this.ctx.origin.offset;
    for (const s of this.list) {
      if (!s.ready || s.thawing || s.tileAtAbs(ax, az) < 0) continue;
      this.blastSheet(s, ax - o.x, az - o.z, 12 + power * 18, power * 2.5, false);
      return `crack! power ${power} at ${Math.round(ax)} ${Math.round(az)}`;
    }
    return 'error: no ice there';
  }

  /** "Crack it all": a crack storm from the centre of every sheet. */
  crackAll(): string {
    let n = 0;
    for (const s of this.list) {
      if (!s.ready || s.thawing) continue;
      const c = s.seedAbs;
      const k = s.tileAtAbs(c.x, c.z);
      if (k < 0) continue;
      for (let i = 0; i < 10; i++) {
        const a = (i / 10) * Math.PI * 2;
        this.addTip(s, k, Math.cos(a), Math.sin(a), ICE.crackReach * 4);
      }
      s.stress[k] = 2;
      s.activate(k);
      this.seedCrack(s, k, 1.5);
      n++;
    }
    return n ? `crack storm on ${n} sheet${n > 1 ? 's' : ''}` : 'error: nothing frozen';
  }

  // ─────────────────────────────── convoy ───────────────────────────────
  convoy(): string {
    const s = this.nearestSheet();
    if (!s || !s.road) return 'error: no frozen lake with an ice road (ice freeze nearest)';
    const trucks = this.ctx.features.trucks as unknown as TruckSystem | undefined;
    if (!trucks?.spawnAi) return 'error: no trucks feature';
    const r = s.road;
    const dx = r.bx - r.ax;
    const dz = r.bz - r.az;
    const L = Math.sqrt(dx * dx + dz * dz);
    const ux = dx / L;
    const uz = dz / L;
    const yaw = Math.atan2(ux, uz);
    const o = this.ctx.origin.offset;
    let made = 0;
    for (let i = 0; i < 3; i++) {
      const d = 60 + i * 48;
      if (d > L - 30) break;
      _p.set(r.ax + ux * d - o.x, s.top + 1.2, r.az + uz * d - o.z);
      // offset into the right lane (right = (-uz, ux) mirrored: right of travel = (-cos yaw, sin yaw))
      _p.x += -uz * -3;
      _p.z += ux * -3;
      const rig = trucks.spawnAi('tanker', _p, yaw, 14, false);
      if (rig) {
        rig.holdHeading = true;
        made++;
      }
    }
    return made ? `ice road convoy: ${made} fuel tanker${made > 1 ? 's' : ''} at 50 km/h across ${s.name}` : 'error: the trucks refused (no fleet?)';
  }

  nearestSheet(): Sheet | null {
    const f = this.focusAbs();
    let best: Sheet | null = null;
    let bd = Infinity;
    for (const s of this.list) {
      if (!s.ready || s.thawing) continue;
      const c = s.seedAbs;
      const d = len2(c.x - f.x, c.z - f.z);
      if (d < bd) {
        bd = d;
        best = s;
      }
    }
    return best;
  }

  /** The nearest unfrozen lake / sea point to the focus (ABSOLUTE), within maxD m. */
  nearestWater(maxD: number): { ax: number; az: number; name: string } | null {
    return this.nearestWaterAt(NaN, NaN, maxD);
  }

  nearestWaterAt(ax: number, az: number, maxD: number): { ax: number; az: number; name: string } | null {
    const f = Number.isFinite(ax) ? { x: ax, z: az } : this.focusAbs();
    const I = this.ctx.terrain?.waterInfo?.(f.x - this.ctx.origin.offset.x, f.z - this.ctx.origin.offset.z, this.wi);
    if (I && (I.kind === 'lake' || I.kind === 'sea') && I.depth > 0.6) return { ax: f.x, az: f.z, name: I.kind === 'sea' ? 'the sea' : 'the lake' };
    let list;
    try {
      list = waterBodiesNear(f.x, f.z, maxD);
    } catch {
      return null;
    }
    for (const b of list) {
      if (b.kind === 'river' || b.dist > maxD) continue;
      if (b.kind === 'lake') return { ax: b.x, az: b.z, name: b.name };
      // a sea: step from its shore point 60 m out to the water
      const dx = b.x - f.x;
      const dz = b.z - f.z;
      const d = Math.max(1, Math.sqrt(dx * dx + dz * dz));
      return { ax: b.x + (dx / d) * 60, az: b.z + (dz / d) * 60, name: b.name };
    }
    return null;
  }

  // ─────────────────────────────── per frame ───────────────────────────────
  update(dt: number): void {
    for (let i = this.list.length - 1; i >= 0; i--) {
      const s = this.list[i];
      if (s.thawing) {
        s.thawT += dt;
        s.uniforms.uGrow.value = Math.max(0, 1 - s.thawT / ICE.thawS);
        if (s.thawT > ICE.thawS) this.dropSheet(s);
        continue;
      }
      s.uniforms.uGrow.value = s.grow * 1.08;
      if (s.grow < 1) {
        s.grow = Math.min(1, s.grow + dt / ICE.growS);
        s.uniforms.uFront.value = 1;
        if (Math.random() < dt * 8) {
          // mist off the freezing front
          const k = Math.floor(Math.random() * s.n);
          if (Math.abs(s.shore[k] - s.grow) < 0.08) this.ctx.fx.mist?.(this.worldOf(s, k, _p), _v3.set(0, 1, 0), 4);
        }
      }
      s.sync();
      this.dress.get(s.id)?.update(dt);
    }
    this.floes.update();
    this.ridges.update(dt);
    this.autoFreeze(dt);
  }

  /** Cold-biome lakes and snowstorms freeze lakes near you; far auto sheets go. */
  private autoFreeze(dt: number): void {
    this.autoT -= dt;
    if (this.autoT > 0) return;
    this.autoT = 2;
    const f = this.focusAbs();
    for (const s of this.list) {
      if (!s.auto || s.thawing) continue;
      const c = s.seedAbs;
      if (len2(c.x - f.x, c.z - f.z) > ICE.dropBeyond) {
        this.dropSheet(s);
        return;
      }
    }
    if (!ICE.autoFreeze || this.building || this.ctx.game.state !== 'driving') return;
    const snow = (this.ctx.env.weather?.snow ?? 0) > ICE.autoSnow;
    const R = ICE.autoRadius;
    let lakes;
    try {
      lakes = lakesInRect(f.x - R, f.z - R, f.x + R, f.z + R);
    } catch {
      return;
    }
    const o = this.ctx.origin.offset;
    for (const L of lakes) {
      const key = `lake.${L.key}`;
      if (this.list.some((s) => s.key === key)) continue;
      if (len2(L.x - f.x, L.z - f.z) > R + L.R) continue;
      let cold = false;
      try {
        const reg = this.ctx.terrain?.regionAt?.(L.x - o.x, L.z - o.z);
        cold = reg?.key === 'arctic' || reg?.key === 'alpine';
      } catch {
        /* no biome data */
      }
      if (!cold && !snow) continue;
      if (this.list.length >= ICE.maxSheets && !this.list.some((s) => s.auto)) return;
      let name = 'Frozen lake';
      try {
        name = lakeBody(L, f.x, f.z).name;
      } catch {
        /* nameless */
      }
      this.freeze(L.x, L.z, cold ? ICE.coldThick : ICE.autoThick, { auto: true, key, name });
      return;
    }
  }

  /** Every frame in every state: the phone FREEZE button logic (scan at 1 Hz while standing still). */
  uiUpdate(realDt: number): void {
    if (this.ctx.game.state !== 'driving') {
      this.freezeTarget = null;
      return;
    }
    const sp = this.ctx.vehicle.active && (this.ctx.game.mode ?? 'car') === 'car' ? this.ctx.vehicle.state.speed : 0;
    this.stillT = Math.abs(sp) < 1 ? this.stillT + realDt : 0;
    if (this.freezeBtnT > 0) {
      this.freezeBtnT -= realDt;
      if (this.freezeBtnT <= 0) this.freezeTarget = null;
    }
    this.scanT -= realDt;
    if (!this.touch || this.scanT > 0 || this.stillT < 1 || this.freezeTarget || this.freezeBtnT < -20) return;
    this.scanT = 2;
    const w = this.nearestWater(300);
    if (!w) return;
    const o = this.ctx.origin.offset;
    if (this.sheetAtLocal(w.ax - o.x, w.az - o.z)) return;
    this.freezeTarget = { ax: w.ax, az: w.az };
    this.freezeBtnT = 8;
  }

  /** The phone context button is up. */
  freezeVisible(): boolean {
    return !!this.freezeTarget && this.freezeBtnT > 0;
  }

  freezeNow(): void {
    const t = this.freezeTarget;
    if (!t) return;
    this.freezeTarget = null;
    this.freezeBtnT = -30; // not again for 10 s after it timed out
    const r = this.freeze(t.ax, t.az, this.wantThick);
    if (r.startsWith('error')) this.ctx.events.emit('toast', { text: `❄️ ${r.slice(7)}` });
  }

  // ─────────────────────────────── stats / commands ───────────────────────────────
  get stats(): { sheets: number; tiles: number; cracked: number; broken: number; floes: number; through: number } {
    let tiles = 0;
    let cracked = 0;
    let broken = 0;
    for (const s of this.list) {
      tiles += s.n;
      for (let k = 0; k < s.n; k++) {
        if (s.state[k] === CRACKED) cracked++;
        else if (s.state[k] === BROKEN) broken++;
      }
    }
    return { sheets: this.list.length, tiles, cracked, broken, floes: this.floes.count, through: this.through };
  }

  ctxToast(text: string): void {
    this.ctx.events.emit('toast', { text: text.startsWith('error: ') ? `❄️ ${text.slice(7)}` : `❄️ ${text}` });
  }

  get thicknessWanted(): number {
    return this.wantThick;
  }

  setThickness(t: number): string {
    this.wantThick = Math.max(0.05, Math.min(5, t));
    for (const s of this.list) if (!s.thawing && s.ready) s.setThickness(this.wantThick, true);
    return `ice thickness ${this.wantThick} m${this.list.length ? ' (every frozen sheet)' : ' (next freeze)'}`;
  }

  /** T6-N05-b: the hockey rink of a sheet (null = none). */
  rinkOf(id: number): Rink | null {
    return this.dress.get(id)?.rink ?? null;
  }

  /** The nearest sheet with a rink. */
  nearestRink(): { sheet: Sheet; rink: Rink } | null {
    const f = this.focusAbs();
    let best: { sheet: Sheet; rink: Rink } | null = null;
    let bd = Infinity;
    for (const s of this.list) {
      const r = this.rinkOf(s.id);
      if (!r || !s.ready || s.thawing) continue;
      const d = len2(r.cx - f.x, r.cz - f.z);
      if (d < bd) {
        bd = d;
        best = { sheet: s, rink: r };
      }
    }
    return best;
  }

  /** Ice skaters on the nearest sheet. */
  skaters(n: number): string {
    const s = this.nearestSheet();
    if (!s) return 'error: nothing frozen';
    const made = this.dress.get(s.id)?.addSkaters(n) ?? 0;
    return made ? `${made} skater${made > 1 ? 's' : ''} on ${s.name}` : 'error: no room for skaters (max 12)';
  }

  /** The 'ice …' command. */
  command(raw: string): string {
    const words = raw.trim().split(/\s+/).filter(Boolean);
    const sub = (words[0] ?? 'status').toLowerCase();
    const num = (i: number, d: number): number => {
      const v = Number(words[i]);
      return Number.isFinite(v) ? v : d;
    };
    const f = this.focusAbs();
    switch (sub) {
      case 'freeze': {
        const where = (words[1] ?? 'nearest').toLowerCase();
        const numeric = Number.isFinite(Number(where));
        const given = numeric || words[2] !== undefined;
        const th = numeric ? Number(where) : num(2, this.wantThick);
        if (where === 'at') {
          const x = num(2, NaN);
          const z = num(3, NaN);
          if (!Number.isFinite(x) || !Number.isFinite(z)) return 'error: ice freeze at <X> <Z> [thickness]';
          const tt = num(4, this.wantThick);
          return this.freeze(x, z, tt, { uniform: words[4] !== undefined });
        }
        if (where === 'here' || numeric) {
          const r = this.freeze(f.x, f.z, th, { uniform: given });
          if (!r.startsWith('error: no water') && !r.startsWith('error: rivers')) return r;
        } else if (where !== 'nearest') {
          // a place phrase: "ice freeze city.bay 3", "ice freeze lake 0.5"
          const last = Number(words[words.length - 1]);
          const ph = Number.isFinite(last) && words.length > 2 ? words.slice(1, -1) : words.slice(1);
          const tt = Number.isFinite(last) && words.length > 2 ? last : this.wantThick;
          const tg = this.ctx.commands.findTarget(ph);
          if (tg) {
            const r = this.freeze(tg.x, tg.z, tt, { uniform: words.length > 2 && Number.isFinite(last) });
            if (!r.startsWith('error')) return r;
            const w = this.nearestWaterAt(tg.x, tg.z, 5000);
            if (w) return this.freeze(w.ax, w.az, tt, { uniform: Number.isFinite(last) && words.length > 2 });
            return `error: no lake or sea near ${tg.name}`;
          }
        }
        const w = this.nearestWater(20000);
        if (!w) return 'error: no lake or sea within 20 km';
        return this.freeze(w.ax, w.az, th, { uniform: given });
      }
      case 'thaw':
        if (words[1] === 'all' || !words[1]) return this.thaw(words[1] === 'all' ? 'all' : this.nearestSheet()?.id ?? 'all');
        return this.thaw(num(1, 0));
      case 'thickness':
      case 'thick':
        return this.setThickness(num(1, this.wantThick));
      case 'crack': {
        const where = (words[1] ?? 'here').toLowerCase();
        const power = num(2, Number.isFinite(Number(where)) ? Number(where) : 1.5);
        if (where === 'all' || where === 'storm') return this.crackAll();
        if (where === 'centre' || where === 'center') {
          const s = this.nearestSheet();
          if (!s) return 'error: nothing frozen';
          const c = s.seedAbs;
          return this.crackAt(c.x, c.z, power);
        }
        // here: under the player, else ahead of the camera
        const r = this.crackAt(f.x, f.z, power);
        if (!r.startsWith('error')) return r;
        const s = this.nearestSheet();
        if (!s) return 'error: nothing frozen';
        const c = s.seedAbs;
        return this.crackAt(c.x, c.z, power);
      }
      case 'ridge':
      case 'ridges': {
        // a pressure ridge ring without the blast: around you (on the ice) or the sheet's centre
        if (words[1] === 'clear') {
          this.ridges.clear();
          return 'ridges cleared';
        }
        const s = this.sheetAtLocal(f.x - this.ctx.origin.offset.x, f.z - this.ctx.origin.offset.z) ?? this.nearestSheet();
        if (!s) return 'error: nothing frozen';
        const at = (words[1] ?? '').toLowerCase();
        const c = at === 'centre' || at === 'center' || s.tileAtAbs(f.x, f.z) < 0 ? s.seedAbs : f;
        const rr = Math.max(12, Math.min(ICE.ridgeMaxR, num(at === 'centre' || at === 'center' || at === 'here' ? 2 : 1, 40)));
        const made = this.ridges.add(s, c.x, c.z, rr, 1.2);
        if (!made) return 'error: no standing ice on that ring';
        const o = this.ctx.origin.offset;
        this.ctx.events.emit('thinice.ridge', { sheet: s.id, position: new THREE.Vector3(c.x - o.x, s.top, c.z - o.z), radius: rr, segments: made });
        return `pressure ridge: ${made} segments in a ${Math.round(rr)} m ring on ${s.name} (walls one way, kickers the other)`;
      }
      case 'rink':
      case 'hockey': {
        const what = (words[1] ?? 'status').toLowerCase();
        let nr = this.nearestRink();
        if (!nr && what === 'go') {
          // a pond with a rink in front of you
          const r = this.ctx.commands.run('spawn thinice.pond');
          return `${r} · a frozen pond with a hockey rink (run "ice rink go" again in a few seconds)`;
        }
        if (!nr) return 'error: no rink yet (lakes and ponds with room get one: ice freeze nearest, or spawn thinice.pond)';
        if (what === 'go') return this.ctx.commands.run(`teleport thinice.rink.${nr.sheet.id}`);
        if (what === 'faceoff' || what === 'reset' || what === 'puck') {
          nr.rink.reset();
          return `faceoff on ${nr.sheet.name}`;
        }
        return `${nr.sheet.name} ${nr.rink.status()}`;
      }
      case 'convoy':
        return this.convoy();
      case 'skaters':
        return this.skaters(Math.max(1, num(1, 6)));
      case 'go': {
        let s = this.nearestSheet();
        if (!s) {
          const r = this.command('freeze nearest');
          if (r.startsWith('error')) return r;
          return `${r} · run "ice go" again in a few seconds`;
        }
        return this.ctx.commands.run(`teleport thinice.${s.id}`);
      }
      case 'cam':
        if (words[1] === 'under') {
          const s = this.nearestSheet();
          if (!s) return 'error: nothing frozen';
          const b = this.ctx.vehicle.chassis;
          if (!b || !this.ctx.vehicle.active) return 'error: needs the car';
          const t = b.translation(_t as RAPIER.Vector);
          const o = this.ctx.origin.offset;
          const k = s.tileAtLocal(t.x, t.z);
          if (k < 0) return 'error: drive onto the ice first';
          this.blastSheet(s, t.x, t.z, 10, 6, false);
          void o;
          return 'the ice gives way under you…';
        }
        return 'ice cam under';
      case 'status':
      case 'stats': {
        const st = this.stats;
        return `thin ice: ${st.sheets} sheet${st.sheets === 1 ? '' : 's'} (${this.list.map((s) => `#${s.id} ${s.name} ${s.n} tiles ${s.thickness} m${s.auto ? ' auto' : ''}${s.road ? ' +road' : ''}`).join(', ') || 'none'}) · cracked ${st.cracked} · broken ${st.broken} · floes ${st.floes} · ridges ${this.ridges.count} · through ${st.through} · next thickness ${this.wantThick} m`;
      }
      default:
        return `error: unknown "ice ${sub}" · ${ICE_DOC}`;
    }
  }

  /** G14 bookmarks: the gca lines that freeze the same sheets again. */
  bookmark(): string {
    return this.list
      .filter((s) => s.ready && !s.thawing && !s.auto && !s.pond)
      .map((s) => `ice freeze at ${Math.round(s.spec.ax)} ${Math.round(s.spec.az)}${s.uniform ? ` ${s.thickness}` : ''}`)
      .join('; ');
  }

  stateJson(): Record<string, unknown> {
    return this.stats;
  }
}

export const ICE_DOC =
  'ice freeze [here|nearest|<place>|at X Z] [thickness m] (freeze the lake / sea bay you stand on or the nearest one, 3 s from the shore; 0.15 eggshell · 0.5 normal · 1.2 truck road · 3 jumbo runway) · ice thaw [all] · ice thickness <m> (every sheet + the next) · ice crack [here|centre|all] [power] (a blast hole + cracks; all = a crack storm) · ice convoy (3 fuel tankers on the ice road, 50 km/h; 1 on phones) · ice skaters [n] · ice rink [go|faceoff|status] (the hockey rink on the nearest frozen lake / pond: go = teleport beside it, or spawn a pond with one; faceoff = puck back on the centre dot) · ice go (teleport onto the nearest frozen lake\'s ice road; freezes one first) · ice cam under (the ice opens under your car: the under-ice camera) · ice ridge [here|centre] [radius m 40] | clear (a pressure ridge ring: tilted slabs, walls one way, kickers the other; big blasts make them by themselves) · ice status';
