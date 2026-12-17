import * as THREE from 'three';
import { reportError } from '../../core/debugOverlay';
import { hash32 } from '../../core/rng';
import { warmMaterials, type WarmItem } from '../../core/warm';
import { len2, len3 } from '../../core/math';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import type { CityDamage } from '../citydamage/CityDamage';
import type { LotRec } from '../citydamage/lots';
import { copyPlane, makePlane, planeDist, type CutPlane } from './clip';
import { SEVER } from './config';
import { CapMesh, CutFacades, syncCool } from './render';
import { ST_FREE, ST_GONE, ST_HOLD, SeveredLot, type PieceHost } from './Piece';
import { builtinAdapters } from './adapters';
import { SeverSound } from './sound';
import type { CutOpts, CutRegion, ISever, SeverAdapter, SeverStats } from './types';

const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _n = new THREE.Vector3();
const _plane = makePlane();
const _region: CutRegion = { ax: 0, ay: 0, az: 0, bx: 0, by: 0, bz: 0, reach: 8 };

/** A cut line running across the scene: sparks + glass pops advance along it. */
interface LineFx {
  ax: number; ay: number; az: number; bx: number; by: number; bz: number;
  t: number; dur: number; done: number; len: number; nx: number; ny: number; nz: number;
}

export const SEVER_DOC = 'sever at <place|here|ahead> [height <m>] [tilt <deg>] [yaw <deg>] · sever skyline <height> · sever me · sever saw [here] · sever wire <m> · sever heal · sever status · sever weapon';

/**
 * T6-N07 · Sever: the planar cutter. `cut(plane)` runs every adapter (D02 buildings built in here: a severed lot =
 * `SeveredLot`; D03 structures, fleet cars, your car, trees, any D01 thing in adapters.ts) and drives the pieces:
 * the beat, the slide, the fall (crush sweep, landing show), shavings, budgets, heal / restore, the cut-line fx.
 */
export class SeverSystem implements FeatureSystem, ISever, PieceHost {
  readonly name = 'sever';
  readonly facades: CutFacades;
  readonly caps: CapMesh;
  readonly sound: SeverSound;
  readonly pieces: SeveredLot[] = [];
  private adapters: SeverAdapter[] = [];
  private lines: LineFx[] = [];
  private offs: (() => void)[] = [];
  private checkT = 0;
  /** `?sever=<gca commands>` deep link (run once 1.5 s into driving). */
  private bootCmd: string | null = typeof location !== 'undefined' ? new URLSearchParams(location.search).get('sever') : null;
  private bootT = 1.5;
  private slowT = 0;
  private ready = false;
  readonly stats: SeverStats = { pieces: 0, sliding: 0, cuts: 0, severed: 0, lastMass: 0, saw: null };
  /** Per-frame hooks of the sub-systems (weapon, sweep, saw) set by index.ts. */
  frameHooks: ((dt: number, realDt: number) => void)[] = [];
  cmd: ((args: string[]) => string) | null = null;
  /** After the camera rig, every frame (the Wire Saw camera). */
  uiHooks: ((realDt: number) => void)[] = [];

  constructor(readonly ctx: GameContext) {
    this.facades = new CutFacades(ctx);
    this.caps = new CapMesh(ctx);
    this.sound = new SeverSound(ctx);
    ctx.sever = this;
    for (const a of builtinAdapters(this)) this.adapters.push(a);
  }

  init(): void {
    const ctx = this.ctx;
    this.facades.init();
    this.caps.init();
    this.ready = true;
    // compile the cut materials behind the loading bar (they first appear mid-game)
    try {
      const items: WarmItem[] = [];
      const fm = this.facades.mesh, cm = this.caps.mesh;
      if (fm) items.push({ material: fm.material as THREE.Material, instanced: 'color', geometry: fm.geometry, shadow: true });
      if (cm) items.push({ material: cm.material as THREE.Material, geometry: cm.geometry, shadow: true });
      warmMaterials(ctx, items);
    } catch (err) {
      reportError('[sever] warm-up failed', err);
    }
    const ev = ctx.events;
    this.offs.push(
      ev.on('originShift', ({ delta }) => this.shift(delta.x, delta.z)),
      ev.on('damage.restored', (e) => this.onRestored(e.near ?? null, e.radius ?? Infinity)),
      ev.on('qualityChanged', () => {
        const sh = !!ctx.quality.current.shadows;
        this.facades.setShadows(sh);
        this.caps.setShadows(sh);
      }),
      ev.on('physicsBudget.cleanup', () => this.cleanup()),
    );
  }

  // ─────────────────────────────── API ───────────────────────────────
  get cityDamage(): CityDamage | null {
    const cd = this.ctx.cityDamage as unknown as CityDamage | undefined;
    return cd && typeof cd.lotOf === 'function' && typeof cd.takeLot === 'function' ? cd : null;
  }

  register(a: SeverAdapter): () => void {
    this.adapters.push(a);
    return () => {
      const i = this.adapters.indexOf(a);
      if (i >= 0) this.adapters.splice(i, 1);
    };
  }

  cut(plane: CutPlane, opts: CutOpts = {}): number {
    if (!this.ready) return 0;
    const p = copyPlane(_plane, plane);
    const nl = len3(p.nx, p.ny, p.nz) || 1;
    p.nx /= nl;
    p.ny /= nl;
    p.nz /= nl;
    if (p.ny < -0.08) {
      p.nx = -p.nx;
      p.ny = -p.ny;
      p.nz = -p.nz;
    }
    let region = opts.region;
    if (!region) {
      // a 2 × quickHalf line through P along the plane, across the view
      const cam = this.ctx.engine.camera.position;
      let fx = p.px - cam.x, fz = p.pz - cam.z;
      const fl = len2(fx, fz) || 1;
      fx /= fl;
      fz /= fl;
      const h = Math.max(4, SEVER.quickHalf);
      region = _region;
      region.ax = p.px - fz * h;
      region.az = p.pz + fx * h;
      region.bx = p.px + fz * h;
      region.bz = p.pz - fx * h;
      region.ay = region.by = p.py;
      region.reach = 8;
    }
    let pieces = 0;
    const m0 = this.massSum();
    const nBefore = this.pieces.length;
    const only = opts.only;
    if (!only || only.includes('buildings')) pieces += this.cutBuildings(p, region, opts);
    for (const a of this.adapters) {
      if (only && !only.includes(a.kind)) continue;
      try {
        pieces += a.cut(p, region, opts);
      } catch (err) {
        reportError(`[sever] adapter ${a.kind} failed`, err);
      }
    }
    this.stats.cuts++;
    // the line itself: sparks + hiss + glass pops along the drawn segment even when it only cut air near things
    const long = len3(region.bx - region.ax, region.by - region.ay, region.bz - region.az) > 150;
    if (!long && opts.source !== 'saw' && opts.source !== 'skyline') this.addLine(region.ax, region.ay, region.az, region.bx, region.by, region.bz, p, pieces > 0 ? 0.45 : 0.3);
    if (opts.source !== 'saw' || pieces > 0) this.sound.hiss(_v.set((region.ax + region.bx) / 2, (region.ay + region.by) / 2, (region.az + region.bz) / 2), pieces > 0 ? 1 : 0.5);
    const mass = (this.massSum() - m0) / 1000;
    if (this.pieces.length > nBefore) this.stats.lastMass = Math.round(mass);
    this.ctx.events.emit('sever.cut', { position: _v.set(p.px, p.py, p.pz), normal: _n.set(p.nx, p.ny, p.nz), pieces, mass: Math.round(mass) });
    this.enforceBudget();
    return pieces;
  }

  private massSum(): number {
    let m = 0;
    for (const p of this.pieces) if (p.body) m += p.mass;
    return m;
  }

  // ─────────────────────────────── buildings (D02) ───────────────────────────────
  private candidates: LotRec[] = [];

  private cutBuildings(plane: CutPlane, region: CutRegion, opts: CutOpts): number {
    const cd = this.cityDamage;
    if (!cd) return 0;
    const mx = (region.ax + region.bx) / 2, mz = (region.az + region.bz) / 2;
    const half = 0.5 * len2(region.bx - region.ax, region.bz - region.az);
    const list = this.candidates;
    list.length = 0;
    _v.set(mx, plane.py, mz);
    cd.forEachSection(_v, half + region.reach + 10, (set, id) => {
      const lot = cd.lotOf(set, id);
      if (lot && list[list.length - 1] !== lot && !list.includes(lot)) list.push(lot);
    });
    const o = this.ctx.origin.offset;
    let made = 0;
    for (const lot of list) {
      const lx = lot.ax - o.x, lz = lot.az - o.z;
      const R = 0.5 * len2(lot.w, lot.d);
      if (segDist2(lx, lz, region.ax, region.az, region.bx, region.bz) > (region.reach + R) ** 2) continue;
      // the lot's own plane (the skyline jitters each tower's slope)
      const lp = lotPlane(plane, lot, lx, lz, opts);
      if (lot.ruined || lot.pendingAct || lot.ruinQueued) continue;
      if (lot.live) {
        // already a fracture set: D02 brings it down from the cut floor
        const yRel = planeDistY(lp, lx, lz) - lot.y;
        if (yRel > 1 && yRel < lot.top - 1) {
          try {
            cd.collapse(lot.set.name, lot.id, lot.slabAt(yRel));
            made++;
          } catch (err) {
            reportError('[sever] live collapse failed', err);
          }
        }
        continue;
      }
      if (this.cutLot(cd, lot, lp, opts)) made++;
    }
    list.length = 0;
    return made;
  }

  private cutLot(cd: CityDamage, lot: LotRec, plane: CutPlane, opts: CutOpts): boolean {
    let p = new SeveredLot(this, lot);
    let ok = false;
    try {
      let r = p.build(plane);
      for (let guard = 0; r < 0 && this.pieces.length && guard < 4; guard++) {
        // no room: the oldest severed building turns to rubble, try again
        this.evict(this.pieces[0], true);
        p.dispose();
        p = new SeveredLot(this, lot);
        r = p.build(plane);
      }
      ok = r > 0;
    } catch (err) {
      reportError('[sever] cut failed', err);
      ok = false;
    }
    if (!ok) {
      p.dispose();
      return false;
    }
    if (!cd.takeLot(lot.set.name, lot.id)) {
      p.dispose();
      return false;
    }
    if (opts.holdS !== undefined && Number.isFinite(opts.holdS)) p.holdS = Math.max(0, opts.holdS);
    this.pieces.push(p);
    this.stats.severed++;
    // windows on the line pop, sparks rain (the system's line fx), the stone groans during the beat
    if (p.lineA.distanceToSquared(p.lineB) > 0.5) this.addLine(p.lineA.x, p.lineA.y, p.lineA.z, p.lineB.x, p.lineB.y, p.lineB.z, plane, 0.4);
    this.sound.groan(p.centre(_v), Math.min(1.4, 0.4 + p.topH / 150), p.holdS);
    return true;
  }

  // ─────────────────────────────── PieceHost ───────────────────────────────
  onSlide(p: SeveredLot): void {
    const ctx = this.ctx;
    const c = p.centre(_v);
    const height = p.topH;
    ctx.events.emit('sever.slide', { position: c, mass: Math.round(p.mass / 1000), height });
    ctx.events.emit('collapse.fall', { position: _v2.set(c.x, p.ground + p.cutH, c.z), height, kind: 'sever', mode: 'rigid' });
    if (height >= 40) {
      ctx.events.emit('bigMoment', {
        position: _v2.set(c.x, p.ground, c.z), score: Math.min(2.4, 0.9 + height / 110), kind: 'collapse',
        radius: Math.max(20, height * 0.55), predictedAt: Math.max(1.2, Math.min(4, Math.sqrt(height) * 0.32)), subject: p.anchor,
      });
    }
    this.sound.creak(c, Math.min(1.2, 0.4 + height / 160));
  }

  onLand(p: SeveredLot, x: number, y: number, z: number, dv: number): void {
    const ctx = this.ctx;
    const first = p.landed === 1;
    const gy = this.groundAt(x, z);
    const at = _v.set(x, Math.max(gy, Math.min(y, gy + 6)) + 0.5, z);
    const massT = p.mass / 1000;
    const size = Math.max(6, p.halfWidth * 2);
    const big = first && p.topH >= 30;
    const fx = ctx.fx;
    // crush what's under it + the neighbours
    try {
      ctx.damage?.apply({
        position: at, radius: size * 0.75 + 6, impulse: Math.min(400, 20 + dv * Math.sqrt(Math.max(1, massT)) * 0.4), kind: 'crush',
        source: 'sever.fall', sourceRef: p,
      });
    } catch (err) {
      reportError('[sever] landing crush failed', err);
    }
    // dust ring + chunks
    const lvl = ctx.quality.level;
    const nd = (lvl === 'low' ? 6 : lvl === 'medium' ? 10 : 16) * (first ? 1 : 0.5);
    for (let k = 0; k < nd; k++) {
      const a = (k / nd) * Math.PI * 2;
      const r = size * (0.4 + 0.4 * ((k * 7) % 5) / 5);
      try {
        fx.dust(_v2.set(at.x + Math.cos(a) * r, gy + 1, at.z + Math.sin(a) * r), Math.min(3, 1 + p.topH / 70));
      } catch {
        /* fx */
      }
    }
    try {
      ctx.damage?.debris.burst(_v2.set(at.x, gy + 2, at.z), { count: Math.min(14, 3 + Math.round(p.topH / 15)), size: Math.min(2.4, 0.6 + size * 0.05), look: 'concrete', color: p.lot.wall, speed: 6 + Math.min(14, dv * 0.6) });
    } catch {
      /* pool */
    }
    if (first) {
      try {
        ctx.terrain?.blastTrees?.(at, size + 8);
      } catch {
        /* terrain */
      }
      const sw = (ctx.features as unknown as Record<string, { spawn?: (o: Record<string, unknown>) => number } | undefined>).shockwave;
      try {
        sw?.spawn?.({ position: _v2.set(at.x, gy + 0.5, at.z), tier: p.topH < 60 ? 'small' : p.topH < 250 ? 'medium' : 'huge', source: 'sever' });
      } catch {
        /* optional */
      }
      ctx.events.emit('collapse.impact', { position: at, energy: 0.5 * p.mass * dv * dv * 1e-6, size: p.topH, kind: 'sever' });
      ctx.events.emit('sever.fall', { position: at, height: p.topH, mass: Math.round(massT) });
      ctx.events.emit('vibrate', { pattern: [90, 50, 220] });
      if (p.topH >= SEVER.bigFall) {
        ctx.game.holdTimeScale('sever', Math.max(0.05, Math.min(1, SEVER.slowmo)));
        this.slowT = Math.max(this.slowT, SEVER.slowmoS);
      }
      if (big) ctx.events.emit('bigMoment', { position: at, score: Math.min(2.6, 1 + p.topH / 90), kind: 'collapse', radius: Math.max(20, p.topH * 0.5) });
    }
    const cam = ctx.engine.camera.position;
    const d = len3(cam.x - at.x, cam.y - at.y, cam.z - at.z);
    const reach = Math.max(150, p.topH * 5);
    if (d < reach) {
      try {
        ctx.cameraRig.shake(Math.min(1, (first ? 0.3 : 0.12) + p.topH / 180) * (1 - d / reach), first ? 1.3 : 0.6);
      } catch {
        /* rig */
      }
    }
  }

  onStumpDown(p: SeveredLot): void {
    const ctx = this.ctx;
    const lot = p.lot;
    const o = ctx.origin.offset;
    const cx = lot.ax - o.x, cz = lot.az - o.z;
    try {
      ctx.damage?.rubble.addPile({ center: _v.set(cx, lot.y, cz), halfX: lot.w * 0.5, halfZ: lot.d * 0.5, height: Math.min(16, Math.max(3, p.cutH * 0.22)), yaw: lot.yaw, look: 'concrete', color: lot.wall, smoke: 0.6 });
    } catch (err) {
      reportError('[sever] stump rubble failed', err);
    }
    for (let k = 0; k < 8; k++) {
      const a = (k / 8) * Math.PI * 2;
      try {
        ctx.fx.dust(_v2.set(cx + Math.cos(a) * lot.w * 0.6, lot.y + 1, cz + Math.sin(a) * lot.d * 0.6), 2.2);
      } catch {
        /* fx */
      }
    }
    ctx.events.emit('citydamage.down', { set: lot.set.name, lot: lot.id, position: _v.set(cx, lot.y, cz), height: p.cutH });
    // the top it carried drops with it
    p.dropStump();
    if (p.state === ST_HOLD) p.release();
    else if (p.body) {
      try {
        p.body.wakeUp();
      } catch {
        /* body */
      }
    }
  }

  // ─────────────────────────────── cut-line fx ───────────────────────────────
  addLine(ax: number, ay: number, az: number, bx: number, by: number, bz: number, plane: CutPlane, dur: number): void {
    if (this.lines.length >= 24) this.lines.shift();
    const len = len3(bx - ax, by - ay, bz - az);
    this.lines.push({ ax, ay, az, bx, by, bz, t: 0, dur: Math.max(0.1, dur), done: 0, len, nx: plane.nx, ny: plane.ny, nz: plane.nz });
  }

  private stepLines(dt: number): void {
    const ctx = this.ctx;
    const step = Math.max(1, SEVER.glassStep);
    for (let i = this.lines.length - 1; i >= 0; i--) {
      const L = this.lines[i];
      L.t += dt;
      const upTo = Math.min(1, L.t / L.dur) * L.len;
      while (L.done <= upTo && L.done <= L.len) {
        const u = L.len > 0 ? L.done / L.len : 0;
        const x = L.ax + (L.bx - L.ax) * u, y = L.ay + (L.by - L.ay) * u, z = L.az + (L.bz - L.az) * u;
        _v.set(x, y, z);
        try {
          ctx.glass?.shatterAt(_v, Math.max(0.5, SEVER.glassR));
        } catch {
          /* glass */
        }
        try {
          ctx.fx.sparks(_v, _n.set(-L.nx, -L.ny, -L.nz), 0.8);
        } catch {
          /* fx */
        }
        L.done += step;
      }
      if (L.t >= L.dur && L.done > L.len) this.lines.splice(i, 1);
    }
  }

  // ─────────────────────────────── loop ───────────────────────────────
  fixedUpdate(dt: number): void {
    for (const p of this.pieces) {
      try {
        p.fixedUpdate(dt);
      } catch (err) {
        reportError('[sever] piece step failed', err);
      }
    }
  }

  postStep(dt: number): void {
    let sliding = 0;
    for (const p of this.pieces) {
      let moving = false;
      try {
        moving = p.postStep(dt);
      } catch (err) {
        reportError('[sever] piece capture failed', err);
      }
      if (moving) {
        sliding++;
        if (p.sweepT <= 0) {
          p.sweepT = Math.max(0.03, SEVER.sweepS);
          this.sweep3(p);
        }
      }
    }
    this.stats.sliding = sliding;
  }

  /** A moving top crushes what it passes through (3 points along its long axis). */
  private sweep3(p: SeveredLot): void {
    const b = p.body;
    const dmg = this.ctx.damage;
    if (!b || !dmg) return;
    const lv = b.linvel(_rv);
    const sp = len3(lv.x, lv.y, lv.z);
    if (sp < SEVER.sweepSpeed) return;
    const r = p.halfWidth + 3;
    const massT = p.mass / 1000;
    for (let k = 0; k < 3; k++) {
      p.sweepPoint(k, 3, _v);
      try {
        dmg.apply({ position: _v, radius: r, impulse: Math.min(300, sp * Math.sqrt(Math.max(1, massT / 3)) * SEVER.sweepK), kind: 'crush', source: 'sever.sweep', sourceRef: p, noDedupe: true });
      } catch {
        /* D01 */
      }
    }
  }

  update(dt: number, alpha: number): void {
    if (!this.ready) return;
    syncCool();
    for (const p of this.pieces) {
      try {
        p.render(alpha);
        this.shavings(p);
      } catch (err) {
        reportError('[sever] piece render failed', err);
      }
    }
    this.stepLines(dt);
    const realDt = this.ctx.engine.realDt;
    if (this.bootCmd && this.ctx.game.state === 'driving') {
      this.bootT -= realDt;
      if (this.bootT <= 0) {
        const c = this.bootCmd;
        this.bootCmd = null;
        try {
          console.info('[sever] boot command:', c, '→', this.ctx.commands.run(c));
        } catch (err) {
          reportError('[sever] boot command failed', err);
        }
      }
    }
    if (this.slowT > 0) {
      this.slowT -= realDt;
      if (this.slowT <= 0) this.ctx.game.holdTimeScale('sever', null);
    }
    for (const h of this.frameHooks) {
      try {
        h(dt, realDt);
      } catch (err) {
        reportError('[sever] frame hook failed', err);
      }
    }
    this.checkT -= dt;
    if (this.checkT <= 0) {
      this.checkT = 1;
      this.checkRestored();
    }
    this.stats.pieces = this.livePieces();
    this.facades.flush();
    this.caps.flush();
  }

  uiUpdate(realDt: number): void {
    for (const h of this.uiHooks) {
      try {
        h(realDt);
      } catch (err) {
        reportError('[sever] ui hook failed', err);
      }
    }
  }

  private livePieces(): number {
    let n = 0;
    for (const p of this.pieces) if (p.body) n++;
    return n;
  }

  /** 0.6–1.8 s into the slide: thin slabs peel off the top's cut face. */
  private shavings(p: SeveredLot): void {
    if (p.shaved || p.state !== ST_FREE || p.slideT < p.shaveAt || !p.body) return;
    p.shaved = true;
    const dmg = this.ctx.damage;
    if (!dmg || p.capsUp.length === 0) return;
    const n = Math.round(SEVER.shavingsMin + Math.random() * Math.max(0, SEVER.shavingsMax - SEVER.shavingsMin));
    p.anchor.updateMatrix();
    const m = p.anchor.matrix;
    const nw = _n.copy(p.n0).transformDirection(m);
    const q = _q.setFromUnitVectors(_up, nw);
    const lv = p.body.linvel(_rv);
    for (let k = 0; k < n; k++) {
      const c = p.capsUp[Math.floor(Math.random() * p.capsUp.length)];
      const pts = c.pts;
      const np = pts.length / 3;
      const i = Math.floor(Math.random() * np), j = (i + 1 + Math.floor(Math.random() * (np - 1))) % np;
      const u = 0.25 + Math.random() * 0.5;
      _v.set(pts[i * 3] + (pts[j * 3] - pts[i * 3]) * u, pts[i * 3 + 1] + (pts[j * 3 + 1] - pts[i * 3 + 1]) * u, pts[i * 3 + 2] + (pts[j * 3 + 2] - pts[i * 3 + 2]) * u).applyMatrix4(m);
      _v.addScaledVector(nw, -0.4);
      try {
        dmg.debris.spawn({
          position: _v, quaternion: q, half: _v2.set(1 + Math.random() * 1.6, 0.2, 0.8 + Math.random() * 1.2), shape: 'slab', look: 'concrete', color: p.lot.wall,
          velocity: _w.set(lv.x - nw.x * 1.5 + (Math.random() - 0.5) * 2, lv.y - 0.5, lv.z - nw.z * 1.5 + (Math.random() - 0.5) * 2), hot: 0.9, life: 14,
        });
      } catch {
        /* pool */
      }
    }
  }

  // ─────────────────────────────── budgets / restore ───────────────────────────────
  private enforceBudget(): void {
    const max = Math.max(1, this.ctx.quality.isMobile ? SEVER.maxPiecesPhone : SEVER.maxPieces);
    let live = this.livePieces();
    for (let i = 0; i < this.pieces.length && live > max; i++) {
      const p = this.pieces[i];
      if (!p.body || p.state === ST_HOLD) continue;
      this.rubbleTop(p);
      live--;
    }
  }

  /** A top becomes a rubble pile where it lies. */
  private rubbleTop(p: SeveredLot): void {
    const c = p.centre(_v);
    const gy = this.groundAt(c.x, c.z);
    if (c.y - gy < p.halfWidth * 3 + 10) {
      try {
        this.ctx.damage?.rubble.addPile({ center: _v2.set(c.x, gy, c.z), halfX: p.halfWidth * 1.2, halfZ: p.halfWidth * 1.2, height: Math.min(14, p.halfWidth * 0.8), look: 'concrete', color: p.lot.wall, smoke: 0.3 });
      } catch {
        /* rubble */
      }
      try {
        this.ctx.fx.dust(_v2.set(c.x, gy + 1, c.z), 2);
      } catch {
        /* fx */
      }
    }
    p.dropUpper();
  }

  /** Make room: the whole lot goes (the top to rubble, the stump to rubble). */
  private evict(p: SeveredLot, rubble: boolean): void {
    if (rubble) {
      if (p.body) this.rubbleTop(p);
      if (!p.stumpDown) this.onStumpDown(p);
    }
    p.dispose();
    const i = this.pieces.indexOf(p);
    if (i >= 0) this.pieces.splice(i, 1);
  }

  /** D01 auto-restore brought a lot back (far away, unseen): drop its pieces. */
  private checkRestored(): void {
    for (let i = this.pieces.length - 1; i >= 0; i--) {
      const p = this.pieces[i];
      if (!p.lot.ruined || !p.lot.handle) {
        p.dispose();
        this.pieces.splice(i, 1);
      } else if (!p.body && p.stumpDown) {
        this.pieces.splice(i, 1);
      }
    }
  }

  private onRestored(near: THREE.Vector3 | null, radius: number): void {
    const o = this.ctx.origin.offset;
    const r2 = radius * radius;
    for (let i = this.pieces.length - 1; i >= 0; i--) {
      const p = this.pieces[i];
      if (near) {
        const dx = p.lot.ax - o.x - near.x, dz = p.lot.az - o.z - near.z;
        if (dx * dx + dz * dz > r2) continue;
      }
      p.dispose();
      this.pieces.splice(i, 1);
    }
  }

  heal(): void {
    const cd = this.cityDamage;
    const list = this.pieces.splice(0);
    for (const p of list) {
      p.dispose();
      const lot = p.lot;
      try {
        if (lot.handle?.dead) lot.handle.restore();
        cd?.restoreLot(lot);
      } catch (err) {
        reportError('[sever] heal failed', err);
      }
    }
    this.pieces.length = 0;
    this.lines.length = 0;
  }

  /** physicsBudget.cleanup: settled tops go to rubble. */
  private cleanup(): void {
    for (const p of this.pieces) if (p.body && p.state === ST_FREE) this.rubbleTop(p);
  }

  sweep(a: THREE.Vector3, b: THREE.Vector3, height: number, seconds?: number): void {
    this.sweeper?.(a, b, height, seconds ?? SEVER.sweepSeconds);
  }
  /** Set by index.ts (Sweep.ts). */
  sweeper: ((a: THREE.Vector3, b: THREE.Vector3, height: number, seconds: number) => void) | null = null;

  command(args: string[]): string {
    return this.cmd ? this.cmd(args) : 'error: sever not ready';
  }

  // ─────────────────────────────── helpers ───────────────────────────────
  groundAt(x: number, z: number): number {
    try {
      const g = this.ctx.world.groundHeightAt(x, z);
      return Number.isFinite(g) ? g : 0;
    } catch {
      return 0;
    }
  }

  private shift(dx: number, dz: number): void {
    this.facades.shift(dx, dz);
    for (const p of this.pieces) p.shift(dx, dz);
    for (const L of this.lines) {
      L.ax -= dx;
      L.az -= dz;
      L.bx -= dx;
      L.bz -= dz;
    }
  }

  json(): Record<string, unknown> {
    const s = this.stats;
    return { pieces: s.pieces, sliding: s.sliding, cuts: s.cuts, severed: s.severed, lastMass: s.lastMass, saw: s.saw };
  }

  dispose(): void {
    for (const off of this.offs) off();
    this.offs.length = 0;
    for (const p of this.pieces) p.dispose();
    this.pieces.length = 0;
    if (this.slowT > 0) this.ctx.game.holdTimeScale('sever', null);
    this.facades.dispose();
    this.caps.dispose();
    this.sound.dispose();
    if (this.ctx.sever === this) this.ctx.sever = undefined;
  }
}

const _rv = { x: 0, y: 0, z: 0 };
const _q = new THREE.Quaternion();
const _up = new THREE.Vector3(0, 1, 0);
const _w = new THREE.Vector3();
const _lp = makePlane();

/** Squared XZ distance from (px, pz) to the segment a → b. */
export function segDist2(px: number, pz: number, ax: number, az: number, bx: number, bz: number): number {
  const dx = bx - ax, dz = bz - az;
  const l2 = dx * dx + dz * dz;
  let t = l2 > 1e-9 ? ((px - ax) * dx + (pz - az) * dz) / l2 : 0;
  t = Math.max(0, Math.min(1, t));
  const ex = ax + dx * t - px, ez = az + dz * t - pz;
  return ex * ex + ez * ez;
}

/** Height of the plane above (x, z) (horizontal-ish planes; vertical ones → the plane point's y). */
function planeDistY(p: CutPlane, x: number, z: number): number {
  if (Math.abs(p.ny) < 0.05) return p.py;
  return p.py - ((x - p.px) * p.nx + (z - p.pz) * p.nz) / p.ny;
}

/** The plane a lot is cut with: the given one, or (skyline) the plane height at the lot centre with a seeded tilt. */
function lotPlane(plane: CutPlane, lot: LotRec, lx: number, lz: number, opts: CutOpts): CutPlane {
  const j = opts.jitterTilt;
  if (!j) return plane;
  const y = planeDistY(plane, lx, lz);
  const h = hash32(lot.id, Math.round(lot.ax), Math.round(lot.az), 7);
  const u = (h & 0xffff) / 0xffff, w = ((h >>> 16) & 0xffff) / 0xffff;
  const tilt = ((j[0] + (j[1] - j[0]) * u) * Math.PI) / 180;
  const dir = w * Math.PI * 2;
  _lp.px = lx;
  _lp.py = y;
  _lp.pz = lz;
  _lp.nx = Math.sin(tilt) * Math.cos(dir);
  _lp.ny = Math.cos(tilt);
  _lp.nz = Math.sin(tilt) * Math.sin(dir);
  return _lp;
}

export { planeDist };
