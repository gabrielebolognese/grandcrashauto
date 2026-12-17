import * as THREE from 'three';
import { CONFIG } from '../../config';
import { reportError } from '../../core/debugOverlay';
import { len2, len3 } from '../../core/math';
import type { TaskHandle } from '../../core/Tasks';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import { blankHandoff } from '../../game/control/carPlayable';
import { PASS_CELL, PK_GALLERY, PK_HAIRPIN, PK_LEDGE, PK_SUMMIT, passCellGen, passCellKnown, passPointAt, passesKnownNear, type Pass } from '../../highway/net/pass';
import { halfPavedMax } from '../../highway/net/route';
import { earthHidden } from '../../world/flat';
import { PASSCFG } from './config';
import { PassEcho } from './echo';
import { passKit } from './kit';
import { Rocks } from './Rocks';
import { Runaway, type TruckType } from './Runaway';
import { Site } from './Site';
import { threeTone } from './horn';
import { PASS_BUS_DEF, PASS_LOGGER_DEF } from './playables';

declare module '../../core/events' {
  interface GameEvents {
    /** T5-N09: a falling car landed on another leg of a pass (count so far, metres dropped). */
    'pass.leg': { pass: string; legs: number; drop: number };
    /** T5-N09: a rockfall net let go (ABSOLUTE net centre). */
    'pass.netReleased': { pass: string; x: number; z: number; rocks: number };
    /** T5-N09: an avalanche started on a pass (ABSOLUTE slab). */
    'pass.avalanche': { pass: string; x: number; z: number };
  }
}

const NAME = 'pass';
const HW = halfPavedMax(1, 'country');

export interface PassRec {
  p: Pass;
  site: Site | null;
  building: boolean;
  dist: number;
  task: TaskHandle | null;
}

interface Tumble {
  on: boolean;
  legs: number;
  lastLeg: number;
  t: number;
  y0: number;
  yMin: number;
  air: number;
  slowDone: boolean;
  lastRoadY: number;
  lastRoadT: number;
  pass: PassRec | null;
}

interface Avalanche {
  rec: PassRec;
  x: number;
  z: number;
  y: number;
  nx: number;
  nz: number;
  w: number;
  t: number;
  spawned: number;
  mounds: boolean;
  /** our own snow lumps + powder (false: E05's slide does the flow, we only bury the legs) */
  own: boolean;
}

const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _n = new THREE.Vector3(0, 1, 0);
const _pt = { x: 0, y: 0, z: 0, tx: 0, tz: 1 };
const _ct = { x: 0, y: 0, z: 0 };
const _cv = { x: 0, y: 0, z: 0 };
const _hitP = new THREE.Vector3();
const _dbV = new THREE.Vector3();
const _dbQ = new THREE.Quaternion();
const _dbH = new THREE.Vector3();
const _eu = new THREE.Euler();

/** D01 damage points of an apply (impulse × kindScale, or explicit damage) at distance d. */
function dmgAt(input: { impulse: number; kind: string; damage?: number; radius: number }, d: number): number {
  const ks = (CONFIG.features as unknown as { damage?: { kindScale?: Record<string, number> } }).damage?.kindScale;
  const base = input.damage ?? input.impulse * (ks?.[input.kind] ?? 4);
  const f = Math.max(0, 1 - d / Math.max(0.5, input.radius));
  return base * f;
}

export class PassSystem implements FeatureSystem {
  readonly name = NAME;
  readonly recs = new Map<string, PassRec>();
  rocks: Rocks | null = null;
  readonly echo: PassEcho;
  runaway: Runaway | null = null;
  private scanT = 0;
  private clock = 0;
  private hidden = false;
  private offs: (() => void)[] = [];
  /** nearest pass rec within echoR (echo faces, tumble, buttons) */
  near: PassRec | null = null;
  private footNear: PassRec | null = null;
  private tum: Tumble = { on: false, legs: 0, lastLeg: -1, t: 0, y0: 0, yMin: 0, air: 0, slowDone: false, lastRoadY: 0, lastRoadT: -99, pass: null };
  private slowT = 0;
  /** s left with YOUR brakes gone (you drive a truck / bus on the pass) */
  playerCut = 0;
  private playerSmokeT = 0;
  private prevV = new THREE.Vector3();
  private prevSpeed = 0;
  private avs: Avalanche[] = [];
  private mounds: { col: number; t: number; inst: number }[] = [];
  private mastAnim: { rec: PassRec; t: number; dir: number; hit: boolean } | null = null;
  private roofAnim: { rec: PassRec; t: number; vx: number; vy: number; vz: number; spin: number } | null = null;
  /** `pass go` while the pass is far / unknown */
  pendingGo: { what: string; until: number } | null = null;
  pendingCmds: string[] = [];
  private search: { gen: Generator<void, Pass[]> | null; cells: [number, number][]; k: number; found: Pass | null; what: string; task: TaskHandle | null } | null = null;
  private legsChip: ReturnType<GameContext['ui']['addButton']> | null = null;
  readonly stats = { passes: 0, built: 0, parapetsBroken: 0, legsBest: 0, tumbles: 0, nets: 0, avalanches: 0, runaways: 0, echoes: 0 };

  constructor(private ctx: GameContext) {
    this.echo = new PassEcho(ctx);
    ctx.ui.addButton({
      id: 'pass.go', slot: 'context', label: 'PASS', icon: '⛰', modes: ['car', 'foot'], priority: 3,
      visible: () => !!this.footNear,
      onPress: () => {
        const r = this.footNear;
        if (r) ctx.events.emit('toast', { text: this.go(r, 'summit'), ms: 2200 });
      },
    });
    ctx.ui.addButton({
      id: 'pass.cut', slot: 'context', label: 'CUT BRAKES', icon: '🛑', modes: ['car'], priority: 4,
      visible: () => !!this.runaway?.cutTarget() || (this.playerCut <= 0 && this.playerHeavyOnPass()),
      onPress: () => {
        const out = this.runaway?.cutTarget() ? this.runaway.cutNearest() : this.cutPlayerBrakes();
        ctx.events.emit('toast', { text: out, ms: 2200 });
      },
    });
    this.legsChip = ctx.ui.addButton({
      id: 'pass.legs', slot: 'chip', label: 'LEGS 0', icon: '⬇', modes: 'all', priority: 4,
      visible: () => this.tum.on && this.tum.legs > 0,
    });
  }

  init(): void {
    const ctx = this.ctx;
    passKit(ctx);
    this.rocks = new Rocks(ctx, {
      roofAt: (ax, az, y) => this.roofAt(ax, az, y),
      onRoll: (ax, y, az, r, sp, vx, vz) => this.breakNear(ax, y, az, r + 1.2, sp, vx, vz, 'rock'),
      onRoad: (ax, y, az) => this.onRoadAt(ax, y, az) !== null,
    });
    this.runaway = new Runaway(ctx, this);
    this.runaway.init();
    this.registerVehicles();
    this.offs.push(
      // a fast car into a parapet goes THROUGH it (the blocks spill over the edge)
      ctx.events.on('impact', (e) => {
        const d = e.other?.data as { pass?: string; panel?: number; piece?: number; mast?: number; hut?: number } | undefined;
        if (!d?.pass) return;
        const rec = this.recs.get(d.pass);
        const s = rec?.site;
        if (!s?.ready) return;
        if (d.panel !== undefined && this.prevSpeed > PASSCFG.breakSpeed && ctx.game.mode === 'car') {
          this.burstPanel(rec!, d.panel, this.prevV.x, this.prevV.z, this.prevSpeed);
          if (this.prevSpeed > 20) {
            this.burstPanel(rec!, d.panel - 1, this.prevV.x, this.prevV.z, this.prevSpeed * 0.7);
            this.burstPanel(rec!, d.panel + 1, this.prevV.x, this.prevV.z, this.prevSpeed * 0.7);
          }
          // keep the car's momentum: through, not back
          const ch = ctx.vehicle?.chassis;
          if (ch) {
            _cv.x = this.prevV.x * 0.85;
            _cv.y = this.prevV.y;
            _cv.z = this.prevV.z * 0.85;
            ch.setLinvel(_cv, true);
          }
        }
      }),
      // blasts / bullets / beams on parapets, nets' anchors, gallery roofs, snow slabs, the hut, the mast
      ctx.events.on('damage.hit', (e) => {
        const inp = e.input;
        if (inp.source === 'pass.rock' || !this.near?.site?.ready) return;
        try {
          this.onDamage(inp);
        } catch (err) {
          reportError('[pass] damage hook failed', err);
        }
      }),
      // the valley echoes
      ctx.events.on('horn', (e) => {
        const f = this.facesNear(e.position);
        if (!f) return;
        if (e.on) this.echo.hornOn(e.position, f);
        else this.echo.hornOff();
      }),
      ctx.events.on('traffic.honk', (e) => {
        const f = this.facesNear(e.position);
        if (f) this.echo.sound('honk', e.position, Math.min(1, 0.3 + e.count * 0.1), f);
      }),
      ctx.events.on('impact', (e) => {
        if (e.strength < PASSCFG.echoImpact) return;
        const f = this.facesNear(e.position);
        if (f) this.echo.sound('crash', e.position, e.strength, f);
      }),
      ctx.events.on('explosion', (e) => {
        const f = this.facesNear(e.position);
        if (f) this.echo.sound('boom', e.position, Math.min(2, 0.6 + e.radius / 20), f);
      }),
      ctx.events.on('collapse.impact', (e) => {
        if (e.energy < 2e6) return;
        const f = this.facesNear(e.position);
        if (f) this.echo.sound('boom', e.position, Math.min(1.5, Math.log10(e.energy) / 7), f);
      }),
      ctx.events.on('physicsBudget.cleanup', () => this.runaway?.cleanup()),
      ctx.events.on('damage.restored', (e) => {
        if (e.near) return;
        this.restoreAll();
      }),
    );
  }

  /** The Col Rider + Timber Mule join V01's fleet (Spawn + Become: fleet.passbus / fleet.passlogger). */
  private registerVehicles(): void {
    const ctx = this.ctx;
    // the two vehicles join V01's fleet (Spawn + Become: fleet.passbus / fleet.passlogger)
    try {
      this.ctx.fleet?.registerDef(PASS_BUS_DEF);
      this.ctx.fleet?.registerDef(PASS_LOGGER_DEF);
      this.ctx.fleet?.registerSpecial('pass.logs', () => ({
        label: ['CUT CHAINS', 'CUT CHAINS'],
        icon: ['⛓️', '⛓️'],
        fixedUpdate: (_dt, host) => {
          const rw = this.runaway;
          if (!rw) return;
          if (rw.playerLogger.body !== host.body) rw.playerLogger.out = false;
          rw.playerLogger.body = host.body;
          rw.playerLogger.seen = performance.now();
        },
        onSpecial: () => this.ctx.events.emit('toast', { text: this.runaway?.cutPlayerChains() ?? '', ms: 1800 }),
        onSpecial2: () => this.ctx.events.emit('toast', { text: this.runaway?.cutPlayerChains() ?? '', ms: 1800 }),
      }));
      this.ctx.fleet?.registerSpecial('pass.bus', () => ({
        label: ['ALPINE HORN', 'ALPINE HORN'],
        icon: ['🎺', '🎺'],
        onSpecial: () => {
          threeTone(ctx, true);
          window.setTimeout(() => threeTone(ctx, false), 1100);
        },
      }));
    } catch (err) {
      reportError('[pass] fleet defs failed', err);
    }
    // H in the Col Rider = the three-tone horn
    this.offs.push(
      ctx.events.on('horn', (e) => {
        if (ctx.vehicle?.defId !== 'passbus' && ctx.vehicle?.defId !== 'fleet.passbus') return;
        threeTone(ctx, e.on);
      }),
    );
  }

  // ───────────────────────────── queries ─────────────────────────────
  private focusAbs(out: { x: number; y: number; z: number }): void {
    const c = this.ctx.engine.camera.position, o = this.ctx.origin.offset;
    out.x = c.x + o.x;
    out.y = c.y;
    out.z = c.z + o.z;
  }

  /** Echo faces of the nearest pass when both the listener and the source (LOCAL) are close enough. */
  private facesNear(pos: THREE.Vector3): Pass['faces'] | null {
    const r = this.near;
    if (!r || r.dist > PASSCFG.echoR) return null;
    const o = this.ctx.origin.offset;
    const p = r.p;
    const iC = Math.round(p.summitS / p.ds);
    if (len2(pos.x + o.x - p.x[iC], pos.z + o.z - p.z[iC]) > PASSCFG.srcR + 1500) return null;
    this.stats.echoes++;
    return p.faces;
  }

  /** Nearest road sample of any built pass at ABSOLUTE (x, y, z) when ON the road (lateral ≤ HW + 0.8, |dy| ≤ 2.4). */
  onRoadAt(ax: number, y: number, az: number): { rec: PassRec; i: number } | null {
    for (const rec of this.recs.values()) {
      const p = rec.p;
      if (ax < p.minX - 20 || ax > p.maxX + 20 || az < p.minZ - 20 || az > p.maxZ + 20) continue;
      let best = -1, bd = Infinity;
      for (let i = 0; i <= p.n; i++) {
        const dy = p.y[i] - y;
        if (dy > 4 || dy < -4) continue;
        const dx = p.x[i] - ax, dz = p.z[i] - az;
        const d = dx * dx + dz * dz;
        if (d < bd) {
          bd = d;
          best = i;
        }
      }
      if (best >= 0 && bd < (HW + 1.5) * (HW + 1.5) && Math.abs(p.y[best] - (y - 0.0)) < 2.6) return { rec, i: best };
    }
    return null;
  }

  /** Top of a gallery roof under (ABSOLUTE) x/z below y + 1, or −Infinity. */
  private roofAt(ax: number, az: number, y: number): number {
    const s = this.near?.site;
    if (!s?.ready || !s.pieces.length) return -Infinity;
    let top = -Infinity;
    for (const pc of s.pieces) {
      if (pc.kind !== 0 || pc.down) continue;
      const dx = ax - pc.x, dz = az - pc.z;
      // panel frame: z along yaw
      const along = dx * Math.sin(pc.yaw) + dz * Math.cos(pc.yaw);
      const across = dx * Math.cos(pc.yaw) - dz * Math.sin(pc.yaw);
      if (Math.abs(along) > pc.hz || Math.abs(across) > pc.hx) continue;
      const t = pc.y + pc.hy;
      if (t < y + 1 && t > top) top = t;
    }
    return top;
  }

  // ───────────────────────────── per frame ─────────────────────────────
  update(dt: number): void {
    const ctx = this.ctx;
    const rdt = ctx.engine.realDt;
    this.clock += rdt;
    if (earthHidden(ctx)) {
      if (!this.hidden) this.setHidden(true);
      return;
    }
    if (this.hidden) this.setHidden(false);
    this.scanT -= rdt;
    if (this.scanT <= 0) {
      this.scanT = 1;
      try {
        this.scan();
      } catch (err) {
        reportError('[pass] scan failed', err);
      }
    }
    if (this.slowT > 0) {
      this.slowT -= rdt;
      if (this.slowT <= 0) ctx.game.holdTimeScale(NAME, null);
    }
    // the car's velocity before this frame's contacts (a parapet burst keeps most of it)
    const ch = ctx.game.mode === 'car' ? ctx.vehicle?.chassis : null;
    if (ch && this.near && this.near.dist < 2500) {
      const v = ch.linvel(_cv as never) as unknown as { x: number; y: number; z: number };
      this.prevV.set(v.x, v.y, v.z);
      this.prevSpeed = len2(v.x, v.z);
    } else this.prevSpeed = 0;
    this.tumble(dt);
    if (this.playerCut > 0) this.playerRunaway(dt);
    this.rocks?.update(dt);
    try {
      this.runaway?.update(dt);
    } catch (err) {
      reportError('[pass] trucks failed', err);
    }
    if (this.avs.length) this.updateAvalanches(dt);
    if (this.mounds.length) this.updateMounds(rdt);
    if (this.mastAnim) this.updateMast(dt);
    if (this.roofAnim) this.updateRoof(dt);
    this.barrelCheck();
  }

  private setHidden(on: boolean): void {
    this.hidden = on;
    for (const r of this.recs.values()) if (r.site) r.site.root.visible = !on;
  }

  private scan(): void {
    const ctx = this.ctx;
    this.focusAbs(_ct);
    const fx = _ct.x, fz = _ct.z;
    const list = passesKnownNear(fx, fz, 12000);
    const seen = new Set<string>();
    let best: PassRec | null = null;
    let foot: PassRec | null = null;
    for (const p of list) {
      seen.add(p.id);
      let r = this.recs.get(p.id);
      if (!r) {
        r = { p, site: null, building: false, dist: Infinity, task: null };
        this.recs.set(p.id, r);
      }
      const dx = Math.max(p.minX - fx, 0, fx - p.maxX), dz = Math.max(p.minZ - fz, 0, fz - p.maxZ);
      r.dist = len2(dx, dz);
      if (!best || r.dist < best.dist) best = r;
      for (const G of [p.gateA, p.gateB]) if (len2(G.x - fx, G.z - fz) < PASSCFG.passButtonR) foot = r;
      if (r.dist < PASSCFG.nearRadius && !r.site && !r.building) this.buildSite(r);
      else if (r.dist > PASSCFG.dropRadius && (r.site || r.building)) this.dropSite(r);
    }
    for (const [id, r] of this.recs) {
      if (seen.has(id)) continue;
      this.dropSite(r);
      this.recs.delete(id);
    }
    this.near = best && best.dist < PASSCFG.echoR + 2000 ? best : null;
    this.footNear = foot && ctx.game.mode !== 'plane' ? foot : null;
    this.stats.passes = this.recs.size;
    // a pending `pass go`: the target streamed in
    // a `pass go` under way (search → warp): it ends when you stand on a built pass (the warp placed you exactly)
    const pg = this.pendingGo;
    if (pg) {
      const r = this.near;
      if ((r?.site?.ready && r.dist < 400 && !ctx.features.teleport?.busy) || this.clock > pg.until) this.pendingGo = null;
    }
    if (this.pendingCmds.length && this.near?.site?.ready && this.near.dist < 600 && !(ctx.features.teleport?.busy)) {
      const cmds = this.pendingCmds.splice(0);
      for (const c of cmds) ctx.commands.run(c);
    }
  }

  private buildSite(r: PassRec): void {
    r.building = true;
    const site = new Site(this.ctx, r.p);
    const gen = site.build();
    r.task = this.ctx.tasks.enqueue(NAME, () => {
      if (!r.building) return true;
      const t0 = performance.now();
      try {
        while (performance.now() - t0 < 2) {
          if (gen.next().done) {
            r.site = site;
            r.building = false;
            r.task = null;
            this.stats.built++;
            site.root.visible = !this.hidden;
            return true;
          }
        }
      } catch (err) {
        reportError('[pass] site build failed', err);
        site.dispose();
        r.building = false;
        r.task = null;
        return true;
      }
      return false;
    });
  }

  private dropSite(r: PassRec): void {
    r.task?.cancel();
    r.task = null;
    r.building = false;
    if (r.site) {
      r.site.dispose();
      r.site = null;
    }
  }

  // ───────────────────────────── parapets ─────────────────────────────
  /** Burst parapet panel k (blocks spill outward along the impact direction). */
  burstPanel(rec: PassRec, k: number, vx: number, vz: number, speed: number): void {
    const s = rec.site;
    if (!s || k < 0 || k >= s.nPanels || s.panBroken[k]) return;
    s.setPanel(k, true);
    this.stats.parapetsBroken++;
    const ctx = this.ctx;
    const deb = ctx.damage?.debris;
    const sp = Math.min(18, speed * 0.6);
    const vl = len2(vx, vz) || 1;
    for (let b = 0; b < s.panBn[k]; b++) {
      s.blockLocal(k, b, _hitP);
      if (deb) {
        _dbV.set((vx / vl) * sp + (Math.random() - 0.5) * 3, 2 + Math.random() * 3, (vz / vl) * sp + (Math.random() - 0.5) * 3);
        _eu.set(0, s.panYaw[k], 0);
        _dbQ.setFromEuler(_eu);
        _dbH.set(0.24, PASSCFG.parapetH / 2, Math.min(1.3, s.panLen[k] / s.panBn[k] / 2));
        try {
          deb.spawn({ position: _hitP, quaternion: _dbQ, half: _dbH, shape: 'box', look: 'stone', velocity: _dbV, angular: _w.set(Math.random() * 4 - 2, Math.random() * 4 - 2, Math.random() * 4 - 2), mass: 900, collide: 'full', settle: 'rubble' });
        } catch {
          /* pool full */
        }
      }
    }
    s.blockLocal(k, 1, _hitP);
    ctx.fx.dust(_hitP, 1.4, 0xbab2a4);
    ctx.events.emit('vibrate', { pattern: [60, 20, 40] });
  }

  /** Something heavy moving at (ABSOLUTE) through radius r: parapet panels it touches burst. */
  breakNear(ax: number, y: number, az: number, r: number, speed: number, vx: number, vz: number, _who: string): number {
    if (speed < PASSCFG.breakSpeed) return 0;
    let n = 0;
    for (const rec of this.recs.values()) {
      const s = rec.site;
      if (!s?.ready) continue;
      const p = rec.p;
      if (ax < p.minX - 20 || ax > p.maxX + 20 || az < p.minZ - 20 || az > p.maxZ + 20) continue;
      for (let k = 0; k < s.nPanels; k++) {
        if (s.panBroken[k]) continue;
        const dy = s.panY[k] - y;
        if (dy > r + 1 || dy < -r - 1.5) continue;
        const dx = ax - s.panX[k], dz = az - s.panZ[k];
        if (dx * dx + dz * dz > (r + s.panLen[k] / 2) * (r + s.panLen[k] / 2)) continue;
        // distance to the panel's chord
        const sy = Math.sin(s.panYaw[k]), cy = Math.cos(s.panYaw[k]);
        const along = dx * sy + dz * cy, across = dx * cy - dz * sy;
        if (Math.abs(along) > s.panLen[k] / 2 + r * 0.5 || Math.abs(across) > r + 0.3) continue;
        this.burstPanel(rec, k, vx, vz, speed);
        n++;
      }
    }
    return n;
  }

  // ───────────────────────────── damage (blasts, bullets) ─────────────────────────────
  private onDamage(inp: { position: THREE.Vector3; radius: number; impulse: number; kind: string; damage?: number; velocity?: THREE.Vector3 }): void {
    const rec = this.near!;
    const s = rec.site!;
    const o = this.ctx.origin.offset;
    const ax = inp.position.x + o.x, az = inp.position.z + o.z, ay = inp.position.y;
    const R = inp.radius + 2;
    const p = rec.p;
    if (ax < p.minX - R - 80 || ax > p.maxX + R + 80 || az < p.minZ - R - 80 || az > p.maxZ + R + 80) return;
    // parapet panels
    for (let k = 0; k < s.nPanels; k++) {
      if (s.panBroken[k]) continue;
      const d = len3(s.panX[k] - ax, s.panY[k] - ay, s.panZ[k] - az) - s.panLen[k] / 2;
      if (d > R) continue;
      s.panHp[k] -= dmgAt(inp, Math.max(0, d));
      if (s.panHp[k] <= 0) {
        const dx = s.panX[k] - ax, dz = s.panZ[k] - az;
        const dl = len2(dx, dz) || 1;
        this.burstPanel(rec, k, (dx / dl) * 12, (dz / dl) * 12, 14);
      }
    }
    // gallery pieces (roof panels fall with their columns)
    for (const pc of s.pieces) {
      if (pc.down || pc.hp === Infinity) continue;
      const d = len3(pc.x - ax, pc.y - ay, pc.z - az) - Math.max(pc.hx, pc.hz);
      if (d > R) continue;
      pc.hp -= dmgAt(inp, Math.max(0, d)) * (inp.kind === 'bullet' ? 0.15 : 1);
      if (pc.hp <= 0) this.dropPiece(rec, pc);
    }
    // snow slabs → avalanche
    p.slabs.forEach((sl, i) => {
      if (s.slabDown[i]) return;
      const d = len3(sl.x - ax, sl.y - ay, sl.z - az) - sl.w / 2;
      if (d > R) return;
      s.slabHp[i] -= dmgAt(inp, Math.max(0, d));
      if (s.slabHp[i] <= 0) this.avalanche(rec, i);
    });
    // rockfall net anchors: 2 of 4 dead = release
    for (let k = 0; k < p.nets.length; k++) {
      if (s.netReleased[k]) continue;
      let dead = 0;
      for (let a = 0; a < 4; a++) {
        const j = k * 4 + a;
        if (s.anchorHp[j] > 0) {
          const d = len3(s.anchorX[j] - ax, s.anchorY[j] - ay, s.anchorZ[j] - az);
          if (d <= R) s.anchorHp[j] -= dmgAt(inp, Math.max(0, d - 1)) * (inp.kind === 'bullet' ? 2.5 : 1);
        }
        if (s.anchorHp[j] <= 0) dead++;
      }
      if (dead >= 2) this.releaseNet(rec, k);
    }
    // hut roof flips, mast topples
    const h = p.hut;
    const dh = len3(h.x - ax, h.y + 3 - ay, h.z - az);
    if (!s.roofOff && dh < R + 6) {
      s.hutHp -= dmgAt(inp, Math.max(0, dh - 5));
      if (s.hutHp <= 0 || (inp.kind === 'explosion' && dh < inp.radius * 0.8)) this.flipRoof(rec, ax, az);
    }
    const m = p.mast;
    const dm = len2(m.x - ax, m.z - az);
    if (!s.mastDown && dm < R + 3 && ay < m.y + 62) {
      s.mastHp -= dmgAt(inp, Math.max(0, dm - 2));
      if (s.mastHp <= 0) this.toppleMast(rec, ax, az);
    }
  }

  private dropPiece(rec: PassRec, pc: Site['pieces'][number]): void {
    const s = rec.site!;
    const ctx = this.ctx;
    const fall = (q: Site['pieces'][number]) => {
      if (q.down) return;
      s.setPiece(q, true);
      s.toLocal(q.x, q.y, q.z, _hitP);
      _eu.set(q.pitch, q.yaw, q.roll, 'YXZ');
      _dbQ.setFromEuler(_eu);
      _dbH.set(Math.min(q.hx, 6), Math.min(q.hy, 3.5), Math.min(q.hz, 6.5));
      try {
        ctx.damage?.debris.spawn({ position: _hitP, quaternion: _dbQ, half: _dbH, shape: q.kind === 0 ? 'slab' : 'box', look: 'concrete', velocity: _dbV.set(0, -1, 0), angular: _w.set(Math.random() - 0.5, 0, Math.random() - 0.5), mass: 18000, collide: 'full', settle: 'rubble' });
      } catch {
        /* pool full */
      }
      ctx.fx.dust(_hitP, 2.2, 0xc8c2b8);
    };
    fall(pc);
    if (pc.kind === 1) {
      // a column gone: the roof panels it carried come down (within 7 m along the gallery)
      for (const q of s.pieces) if (q.kind === 0 && q.gal === pc.gal && len2(q.x - pc.x, q.z - pc.z) < q.hz + 7) fall(q);
    }
    ctx.events.emit('collapse.impact' as never, { position: s.toLocal(pc.x, pc.y, pc.z, _v), energy: 4e6, size: 12, kind: 'gallery' } as never);
  }

  // ───────────────────────────── nets ─────────────────────────────
  releaseNet(rec: PassRec, k: number): number {
    const s = rec.site;
    const rocks = this.rocks;
    if (!s?.ready || !rocks || s.netReleased[k]) return 0;
    s.netReleased[k] = true;
    s.rebuildNetMesh();
    const N = rec.p.nets[k];
    let n = 0;
    for (let q = 0; q < N.rocks; q++) {
      const u = (Math.random() - 0.5) * N.w * 0.9;
      const back = 1 + Math.random() * 6;
      const x = N.x + N.ax * u - N.nx * back, z = N.z + N.az * u - N.nz * back;
      const sp = 2 + Math.random() * 4;
      const r = 0.4 + Math.pow(Math.random(), 2.2) * 0.85; // 0.8–2.5 m across
      if (rocks.spawn(x, N.y + 0.8 + Math.random() * 3, z, N.nx * sp + (Math.random() - 0.5) * 2, Math.random() * 2, N.nz * sp + (Math.random() - 0.5) * 2, r)) n++;
    }
    s.toLocal(N.x, N.y + 2, N.z, _hitP);
    this.ctx.fx.dust(_hitP, 3, 0x9c968c);
    this.ctx.events.emit('pass.netReleased', { pass: rec.p.id, x: N.x, z: N.z, rocks: n });
    this.ctx.events.emit('bigMoment', { position: _hitP.clone(), score: 0.7, kind: 'rockfall', radius: 60 });
    this.stats.nets++;
    return n;
  }

  // ───────────────────────────── avalanche (E05 if present, else our own flow) ─────────────────────────────
  avalanche(rec: PassRec, slab: number): string {
    const s = rec.site;
    if (!s?.ready) return 'error: the pass is not built';
    const sl = rec.p.slabs[slab];
    if (!sl) return 'error: no snow slab';
    if (s.slabDown[slab]) return 'that slab already went';
    s.setSlab(slab, true);
    this.stats.avalanches++;
    this.ctx.events.emit('pass.avalanche', { pass: rec.p.id, x: sl.x, z: sl.z });
    // E05 (feature slides) owns avalanches when it is there: its snow slide runs down the fall line from the slab
    let own = true;
    const e05 = this.ctx.features.slides;
    if (e05?.start) {
      try {
        const r = e05.start({ ax: sl.x, az: sl.z, kind: 'snow', width: Math.max(60, sl.w), snap: 0, source: 'pass' });
        own = typeof r !== 'number';
      } catch {
        own = true;
      }
    }
    this.avs.push({ rec, x: sl.x, z: sl.z, y: sl.y, nx: sl.nx, nz: sl.nz, w: sl.w, t: 0, spawned: 0, mounds: false, own });
    s.toLocal(sl.x, sl.y, sl.z, _hitP);
    this.ctx.events.emit('bigMoment', { position: _hitP.clone(), score: 0.8, kind: 'avalanche', radius: 120 });
    this.ctx.events.emit('explosion', { position: _hitP.clone(), radius: 10, force: 0 });
    return `❄️ avalanche: the slab above ${rec.p.name} lets go`;
  }

  private updateAvalanches(dt: number): void {
    const rocks = this.rocks;
    for (let a = this.avs.length - 1; a >= 0; a--) {
      const av = this.avs[a];
      av.t += dt;
      // snow lumps pour out for 4 s along the fall line, a powder burst every 0.25 s
      const want = av.own ? Math.min(70, Math.floor(av.t * 18)) : 0;
      while (av.spawned < want && rocks) {
        av.spawned++;
        const u = (Math.random() - 0.5) * av.w;
        const x = av.x + -av.nz * u, z = av.z + av.nx * u;
        const sp = 6 + Math.random() * 6;
        rocks.spawn(x, av.y + 1 + Math.random() * 2, z, av.nx * sp, 1, av.nz * sp, 0.9 + Math.random() * 1.3, 1);
      }
      if (av.own && Math.floor(av.t * 4) !== Math.floor((av.t - dt) * 4) && av.t < 6) {
        const o = this.ctx.origin.offset;
        const fx = av.x + av.nx * av.t * 9, fz = av.z + av.nz * av.t * 9;
        const gy = this.ctx.world.groundHeightAt(fx - o.x, fz - o.z);
        this.ctx.fx.dust(_hitP.set(fx - o.x, gy + 2, fz - o.z), 3.5, 0xf2f5ff);
      }
      // the flow buries the open legs below: a snow mound on the nearest open leg samples (120 s)
      if (!av.mounds && av.t > 3) {
        av.mounds = true;
        this.buryLegs(av);
      }
      if (av.t > 9) this.avs.splice(a, 1);
    }
  }

  private buryLegs(av: Avalanche): void {
    const rec = av.rec, s = rec.site, p = rec.p;
    if (!s?.ready) return;
    let made = 0;
    // walk down the fall line: the first two open (non-gallery) road samples within 12 m of the line
    for (let step = 10; step < 260 && made < 2; step += 6) {
      const x = av.x + av.nx * step, z = av.z + av.nz * step;
      for (let i = 0; i <= p.n; i += 2) {
        if (p.kind[i] === PK_GALLERY || p.kind[i] === PK_LEDGE) continue;
        if (len2(p.x[i] - x, p.z[i] - z) > 10) continue;
        this.addMound(rec, i);
        made++;
        step += 25;
        break;
      }
    }
  }

  private addMound(rec: PassRec, i: number): void {
    const ctx = this.ctx;
    const p = rec.p;
    const o = ctx.origin.offset;
    passPointAt(p, i * p.ds, _pt);
    const yaw = Math.atan2(_pt.tx, _pt.tz);
    const RAP = (ctx.physics as unknown as { RAPIER?: unknown }).RAPIER;
    void RAP;
    const col = this.runaway!.makeMoundCollider(_pt.x - o.x, _pt.y, _pt.z - o.z, yaw);
    const inst = this.runaway!.showMound(_pt.x, _pt.y, _pt.z, yaw, true, -1);
    this.mounds.push({ col, t: PASSCFG.moundLife, inst });
  }

  private updateMounds(rdt: number): void {
    for (let k = this.mounds.length - 1; k >= 0; k--) {
      const m = this.mounds[k];
      m.t -= rdt;
      if (m.t > 0) continue;
      const c = this.ctx.physics.world.getCollider(m.col);
      if (c) this.ctx.physics.world.removeCollider(c, false);
      this.runaway?.showMound(0, 0, 0, 0, false, m.inst);
      this.mounds.splice(k, 1);
    }
  }

  // ───────────────────────────── summit: hut roof, mast ─────────────────────────────
  private flipRoof(rec: PassRec, ax: number, az: number): void {
    const s = rec.site!;
    if (s.roofOff || !s.roof) return;
    s.roofOff = true;
    const h = rec.p.hut;
    const dx = h.x - ax, dz = h.z - az;
    const dl = len2(dx, dz) || 1;
    this.roofAnim = { rec, t: 0, vx: (dx / dl) * 9, vy: 14, vz: (dz / dl) * 9, spin: (Math.random() < 0.5 ? -1 : 1) * 3 };
  }

  private updateRoof(dt: number): void {
    const a = this.roofAnim!;
    const roof = a.rec.site?.roof;
    if (!roof) {
      this.roofAnim = null;
      return;
    }
    a.t += dt;
    a.vy -= 9.81 * dt;
    roof.position.x += a.vx * dt;
    roof.position.y += a.vy * dt;
    roof.position.z += a.vz * dt;
    roof.rotation.x += a.spin * dt;
    roof.rotation.z += a.spin * 0.6 * dt;
    if (roof.position.y < a.rec.p.hut.y - 30 || a.t > 4) {
      // it lands: the roof shatters into tiles + beams
      roof.updateMatrixWorld();
      _hitP.setFromMatrixPosition(roof.matrixWorld);
      try {
        this.ctx.damage?.debris.burst(_hitP, { count: 16, size: 0.8, look: 'wood', speed: 6 });
      } catch {
        /* pool */
      }
      roof.visible = false;
      const h = a.rec.p.hut;
      roof.position.set(h.x - a.rec.site!.ax, h.y, h.z - a.rec.site!.az);
      roof.rotation.set(0, h.yaw - Math.PI / 2, 0);
      this.roofAnim = null;
    }
  }

  private toppleMast(rec: PassRec, ax: number, az: number): void {
    const s = rec.site!;
    if (s.mastDown || !s.mast) return;
    s.mastDown = true;
    const m = rec.p.mast;
    const dir = Math.atan2(m.x - ax, m.z - az);
    this.mastAnim = { rec, t: 0, dir, hit: false };
    this.ctx.events.emit('toast', { text: '📡 the radio mast is going over', ms: 1800 });
  }

  private updateMast(dt: number): void {
    const a = this.mastAnim!;
    const mast = a.rec.site?.mast;
    if (!mast) {
      this.mastAnim = null;
      return;
    }
    a.t += dt;
    // a hinge fall: θ'' ∝ sin θ, eased
    const th = Math.min(Math.PI / 2, 0.02 * Math.exp(a.t * 1.6));
    // tilt about the horizontal axis ⟂ to the fall direction
    _v.set(Math.cos(a.dir), 0, -Math.sin(a.dir));
    mast.quaternion.setFromAxisAngle(_v, th);
    if (th >= Math.PI / 2 && !a.hit) {
      a.hit = true;
      const m = a.rec.p.mast;
      const s = a.rec.site!;
      for (const f of [0.35, 0.7, 1]) {
        s.toLocal(m.x + Math.sin(a.dir) * 60 * f, m.y + 1, m.z + Math.cos(a.dir) * 60 * f, _hitP);
        _hitP.y = this.ctx.world.groundHeightAt(_hitP.x, _hitP.z) + 1;
        this.ctx.fx.dust(_hitP, 2.5, 0xb8b0a0);
        this.ctx.damage?.apply({ position: _hitP.clone(), radius: 8, impulse: 20, kind: 'crush', source: 'pass.mast', falloff: 'smooth' });
      }
      this.ctx.events.emit('collapse.impact' as never, { position: _hitP.clone(), energy: 8e6, size: 60, kind: 'mast' } as never);
      this.mastAnim = null;
    }
  }

  // ───────────────────────────── runaway ramp barrels ─────────────────────────────
  private barrelCheck(): void {
    const s = this.near?.site;
    if (!s?.ready || !s.barrels) return;
    const run = this.runaway;
    const o = this.ctx.origin.offset;
    // the player's car + the runaway trucks
    const ch = this.ctx.game.mode === 'car' ? this.ctx.vehicle?.chassis : null;
    const pts: number[] = [];
    if (ch && this.prevSpeed > 4) {
      const t = ch.translation(_ct as never) as unknown as { x: number; y: number; z: number };
      pts.push(t.x + o.x, t.y, t.z + o.z, this.prevSpeed);
    }
    run?.pushPositions(pts);
    if (!pts.length) return;
    for (let k = 0; k < s.barrelDown.length; k++) {
      if (s.barrelDown[k]) continue;
      for (let q = 0; q < pts.length; q += 4) {
        const dx = pts[q] - s.barrelX[k], dz = pts[q + 2] - s.barrelZ[k];
        if (dx * dx + dz * dz > 6.5 || Math.abs(pts[q + 1] - s.barrelY[k]) > 4) continue;
        s.setBarrel(k, true);
        s.toLocal(s.barrelX[k], s.barrelY[k] + 0.6, s.barrelZ[k], _hitP);
        this.ctx.fx.dust(_hitP, 1.6, 0xe0c890);
        try {
          this.ctx.damage?.debris.burst(_hitP, { count: 4, size: 0.4, look: 'paint', color: 0xf5c518, speed: 5 });
        } catch {
          /* pool */
        }
        break;
      }
    }
  }

  // ───────────────────────────── your own brakes ─────────────────────────────
  /** You drive a truck / bus (fleet heavy class) on a built pass. */
  playerHeavyOnPass(): boolean {
    const ctx = this.ctx;
    if (ctx.game.mode !== 'car' || !this.near?.site?.ready || this.near.dist > 40) return false;
    const id = ctx.vehicle?.defId;
    if (!id) return false;
    const d = ctx.fleet?.def(id.replace(/^fleet\./, ''));
    return !!d && (d.cls === 'truck' || d.cls === 'bus' || d.mass > 6000);
  }

  cutPlayerBrakes(): string {
    if (!this.playerHeavyOnPass()) return 'drive a truck or a bus on the pass first (Tab ▸ Become ▸ Col Rider / Timber Mule)';
    this.playerCut = 45;
    this.ctx.events.emit('vibrate', { pattern: [120, 60, 120] });
    return '🛑 YOUR brakes are gone: steer, and pray for the runaway ramp';
  }

  /** Braking does nothing for 45 s (an impulse undoes it), the wheels smoke and spark. */
  private playerRunaway(dt: number): void {
    const ctx = this.ctx;
    this.playerCut -= dt;
    const ch = ctx.game.mode === 'car' ? ctx.vehicle?.chassis : null;
    if (!ch) {
      this.playerCut = 0;
      return;
    }
    const v = ch.linvel(_cv as never) as unknown as { x: number; y: number; z: number };
    const sp = len3(v.x, v.y, v.z);
    if (sp < 1.5) return;
    const brake = Math.max(ctx.vehicle?.state.brake ?? 0, ctx.vehicle?.state.handbrake ? 1 : 0);
    const k = ch.mass() * (brake * 7 + 0.4) * dt;
    _cv.x = (v.x / sp) * k;
    _cv.y = 0;
    _cv.z = (v.z / sp) * k;
    ch.applyImpulse(_cv, true);
    this.playerSmokeT -= dt;
    if (this.playerSmokeT <= 0) {
      this.playerSmokeT = 0.1;
      const t = ch.translation(_ct as never) as unknown as { x: number; y: number; z: number };
      ctx.fx.smoke(_hitP.set(t.x, t.y - 0.4, t.z), 0.6);
      if (brake > 0.3) ctx.fx.sparks(_hitP, _n, 0.4);
    }
    if (this.playerCut <= 0) ctx.events.emit('toast', { text: '🛑 your brakes are back', ms: 1600 });
  }

  // ───────────────────────────── the tumble tracker ─────────────────────────────
  private tumble(dt: number): void {
    const ctx = this.ctx, T = this.tum;
    const rec = this.near;
    const ch = ctx.game.mode === 'car' ? ctx.vehicle?.chassis : null;
    if (!ch || !rec?.site?.ready || rec.dist > 50) {
      if (T.on) this.endTumble();
      return;
    }
    const o = ctx.origin.offset;
    const t = ch.translation(_ct as never) as unknown as { x: number; y: number; z: number };
    const ax = t.x + o.x, ay = t.y, az = t.z + o.z;
    const hit = this.onRoadAt(ax, ay - 0.6, az);
    if (hit && hit.rec === rec) {
      const p = rec.p;
      let leg = p.leg[hit.i];
      if (p.kind[hit.i] === PK_SUMMIT) leg = -2;
      if (leg === -1 && p.kind[hit.i] !== PK_HAIRPIN) leg = -3 - (hit.i * p.ds < p.summitS ? 0 : 1);
      if (T.on) {
        if (leg !== T.lastLeg) {
          T.legs++;
          T.lastLeg = leg;
          T.t = 0;
          const drop = T.y0 - ay;
          this.legsChip?.setLabel(`LEGS ${T.legs}`);
          this.legsChip?.flash();
          ctx.events.emit('pass.leg', { pass: p.id, legs: T.legs, drop });
          ctx.events.emit('vibrate', { pattern: [50] });
          if (!T.slowDone && drop > PASSCFG.slowDrop) {
            T.slowDone = true;
            this.slowT = PASSCFG.slowS;
            ctx.game.holdTimeScale(NAME, PASSCFG.slowScale);
            ctx.events.emit('bigMoment', { position: _hitP.set(t.x, t.y, t.z).clone(), score: 0.85, kind: 'pass tumble', radius: 40 });
          }
        }
      } else {
        T.lastLeg = leg;
      }
      T.lastRoadY = p.y[hit.i];
      T.lastRoadT = this.clock;
    }
    const v = ch.linvel(_cv as never) as unknown as { x: number; y: number; z: number };
    if (!T.on) {
      // left the road downward (over the parapet / off a hairpin)
      if (!hit && this.clock - T.lastRoadT < 1.2 && ay < T.lastRoadY - 2.5 && v.y < -3) {
        T.on = true;
        T.legs = 0;
        T.t = 0;
        T.air = 0;
        T.y0 = T.lastRoadY;
        T.yMin = ay;
        T.slowDone = false;
        T.pass = rec;
        this.legsChip?.setLabel('LEGS 0');
      }
      return;
    }
    T.t += dt;
    T.air += dt;
    T.yMin = Math.min(T.yMin, ay);
    const sp = len3(v.x, v.y, v.z);
    if (T.t > PASSCFG.legWindow && (sp < 3 || hit)) this.endTumble();
    else if (T.air > 30) this.endTumble();
  }

  private endTumble(): void {
    const T = this.tum;
    if (!T.on) return;
    T.on = false;
    if (T.legs <= 0) return;
    const drop = Math.max(0, T.y0 - T.yMin);
    this.stats.tumbles++;
    this.stats.legsBest = Math.max(this.stats.legsBest, T.legs);
    this.ctx.events.emit('stunt', { kind: 'switchback', airTime: T.air, distance: drop, rolls: T.legs });
    this.ctx.events.emit('toast', { text: `⬇ ${T.legs} LEG${T.legs > 1 ? 'S' : ''} down ${T.pass?.p.name ?? 'the pass'} · ${Math.round(drop)} m · score ${Math.round(T.legs * drop)}`, ms: 3200 });
  }

  // ───────────────────────────── go / teleport ─────────────────────────────
  /** Station + heading for a `pass go` target. */
  poseFor(p: Pass, what: string): { s: number; dir: number; label: string } {
    const w = what.toLowerCase();
    if (w === 'face') {
      // a middle leg of face A, driving along it: the stack above you
      const legsA = p.legs.filter((l) => l.face === 0);
      const L = legsA[Math.max(0, Math.floor(legsA.length * 0.35))] ?? p.legs[0];
      return { s: (L.s0 + L.s1) / 2, dir: 1, label: `on leg ${L.id + 1} of ${p.legs.length}, the stacked face above you` };
    }
    if (w === 'ramp') {
      const r = p.ramps[0];
      const L = p.legs[0];
      const s = r ? Math.min(L.s1 - 5, r.s + 160) : L.s1;
      return { s, dir: -1, label: 'leg 1, 160 m above the runaway truck ramp (going down)' };
    }
    if (w === 'foot') return { s: 20, dir: 1, label: 'the foot of the pass, by the highway' };
    // summit: on the road just down face A, heading down
    return { s: Math.max(30, p.summitS - 45), dir: -1, label: `the col (${Math.round(p.alt)} m), heading down ${p.bends.length} hairpins` };
  }

  go(rec: PassRec, what: string): string {
    const ctx = this.ctx;
    const p = rec.p;
    const tp = ctx.features.teleport;
    const pose = this.poseFor(p, what);
    passPointAt(p, pose.s, _pt);
    const ax = _pt.x, az = _pt.z, y = _pt.y;
    const dx = _pt.tx * pose.dir, dz = _pt.tz * pose.dir;
    // the right-hand lane of your direction
    const lx = ax - dz * 1.7, lz = az + dx * 1.7;
    const yaw = Math.atan2(dx, dz);
    if (rec.site?.ready && rec.dist < 1500) {
      const o = ctx.origin.offset;
      const place = () => {
        const hd = blankHandoff();
        hd.position.set(lx - o.x, y + 1, lz - o.z);
        hd.yaw = yaw;
        hd.grounded = true;
        hd.agl = 0;
        hd.velocity.set(0, 0, 0);
        ctx.control.place(hd);
        ctx.fx.clearAll();
      };
      if (ctx.game.state !== 'driving') ctx.game.play();
      if (ctx.game.mode === 'plane') ctx.planes.backToCar();
      else if (ctx.game.mode !== 'car') void ctx.control.become('car');
      let done = false;
      const once = () => {
        if (done) return;
        done = true;
        try {
          place();
        } catch (err) {
          reportError('[pass] go failed', err);
        }
      };
      ctx.ui.fade(once);
      window.setTimeout(once, 1500);
      return `⛰ ${p.name}: ${pose.label}`;
    }
    if (!tp) return 'error: teleport off';
    this.pendingGo = { what, until: this.clock + 90 };
    const out = tp.go({ id: `pass-${p.id}-${what}`, name: `${p.name} (${what})`, icon: '⛰', ax: lx, az: lz }, { alt: 'ground', exact: true, y: y + 0.6, yaw });
    return out.startsWith('error') ? out : `⛰ to ${p.name} · it streams in, then you are put on ${pose.label}`;
  }

  /** `pass go` with no pass known around you: search the pass cells nearest first (sliced), then teleport. */
  goFar(what: string): string {
    const ctx = this.ctx;
    if (this.search) return `⛰ still searching for a switchback pass… (${this.search.k}/${this.search.cells.length} cells)`;
    this.focusAbs(_ct);
    const ci = Math.floor(_ct.x / PASS_CELL), cj = Math.floor(_ct.z / PASS_CELL);
    const R = 9;
    const cells: [number, number][] = [];
    for (let j = cj - R; j <= cj + R; j++) for (let i = ci - R; i <= ci + R; i++) cells.push([i, j]);
    cells.sort((a, b) => (a[0] - ci) ** 2 + (a[1] - cj) ** 2 - ((b[0] - ci) ** 2 + (b[1] - cj) ** 2));
    const S = { gen: null as Generator<void, Pass[]> | null, cells, k: 0, found: null as Pass | null, what, task: null as TaskHandle | null };
    this.search = S;
    this.pendingGo = { what, until: this.clock + 120 };
    S.task = ctx.tasks.enqueue(NAME, () => {
      const t0 = performance.now();
      try {
        while (performance.now() - t0 < 3) {
          if (!S.gen) {
            if (S.k >= S.cells.length) {
              this.search = null;
              ctx.events.emit('toast', { text: '⛰ no switchback pass within ~37 km (they need a long mountain tunnel)', ms: 3000 });
              return true;
            }
            const [i, j] = S.cells[S.k++];
            if (passCellKnown(i, j)) {
              S.gen = passCellGen(i, j); // cached: returns at once
            } else S.gen = passCellGen(i, j);
          }
          const r = S.gen.next();
          if (r.done) {
            S.gen = null;
            if (r.value.length) {
              const p = r.value[0];
              this.search = null;
              const rec: PassRec = this.recs.get(p.id) ?? { p, site: null, building: false, dist: Infinity, task: null };
              this.recs.set(p.id, rec);
              ctx.events.emit('toast', { text: this.go(rec, what), ms: 2600 });
              return true;
            }
          }
        }
      } catch (err) {
        reportError('[pass] search failed', err);
        this.search = null;
        return true;
      }
      return false;
    });
    return `⛰ searching the mountains for the nearest switchback pass (${what})…`;
  }

  /** Every site back as built (parapets, galleries, slabs, nets, roof, mast, barrels) + rocks / trucks cleared. */
  restoreAll(): void {
    for (const r of this.recs.values()) r.site?.restore();
    this.rocks?.clear();
    this.runaway?.cleanup();
    for (const m of this.mounds) {
      const c = this.ctx.physics.world.getCollider(m.col);
      if (c) this.ctx.physics.world.removeCollider(c, false);
      this.runaway?.showMound(0, 0, 0, 0, false, m.inst);
    }
    this.mounds.length = 0;
    this.avs.length = 0;
    this.mastAnim = null;
    this.roofAnim = null;
  }

  nearestRec(): PassRec | null {
    let best: PassRec | null = null;
    for (const r of this.recs.values()) if (!best || r.dist < best.dist) best = r;
    return best;
  }

  /** Spawn a truck on the nearest built pass (god / commands). */
  spawnRunaway(type: TruckType, brakes: boolean): string {
    const r = this.near;
    if (!r?.site?.ready || !this.runaway) return 'error: no switchback pass built near you ("pass go face" first)';
    return this.runaway.spawnOn(r, type, brakes);
  }

  dispose(): void {
    for (const off of this.offs) off();
    this.offs.length = 0;
    for (const r of this.recs.values()) this.dropSite(r);
    this.recs.clear();
    this.rocks?.dispose();
    this.runaway?.dispose();
    this.search?.task?.cancel();
    this.ctx.tasks.cancel(NAME);
    if (this.slowT > 0) this.ctx.game.holdTimeScale(NAME, null);
  }
}
