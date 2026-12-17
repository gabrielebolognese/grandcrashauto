import * as THREE from 'three';
import { reportError } from '../../core/debugOverlay';
import { leakWatch } from '../../core/leakWatch';
import { sharedStandard } from '../../core/materials';
import { warmMaterials } from '../../core/warm';
import type { GameContext, HudButtonHandle } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import { earthHidden } from '../../world/flat';
import { LiveMarks } from '../../world/liveMarks';
import { guaranteedStructureSites } from '../structures/lattice';
import type { StructureInstance } from '../structures/Streamer';
import type { StructureSite } from '../structures/types';
import { Clouds } from './Clouds';
import { ROCKET } from './config';
import { DebrisRain } from './Debris';
import { LAYOUT, ROCKET_DIMS, ROCKET_TYPE, rocketSitesInRect, sitePhase } from './gen';
import { armGeometry, complexGeometry, crawlerGeometry, debrisGeometry, hallSectionGeometry, stage1Geometry, stage2Geometry, stage3Geometry, towerSectionGeometry } from './models';
import { plumeKit } from './plume';
import { LaunchSite } from './Site';
import { trajectory, type TrajPose } from './trajectory';
import type { RocketHost, RocketKit } from './types';

/**
 * S12 · The rocket feature system (slot postVehicle): the shared kit (geometries, one vertex-colour material, the
 * plume shader, the cloud puffs, the debris rain), the live launch sites built by the S01 streamer, the launch clock
 * (game time, advanced in fixed steps: every site's cycle is a pure function of it), the HUD countdown chip (≤ 20 km),
 * the map marks (`rocket:<key>`), one-shot timers (secondary blasts, the tower peeling, the tank farm) and slow-mo.
 */

export interface KnownSite {
  site: StructureSite;
  dist: number;
}

export interface RocketApi {
  /** Built launch sites, nearest first. */
  live(): { site: LaunchSite; dist: number }[];
  /** Launch sites known around the focus (≤ 60 km, cachedOnly), nearest first. */
  known(r?: number): KnownSite[];
  /** τ (s from lift-off) of a site, loaded or not. */
  tauOf(site: StructureSite): number;
  /** Set a site's countdown so lift-off is in `s` s. */
  launchIn(site: StructureSite, s: number): void;
  readonly clock: number;
  readonly stats: Record<string, number>;
}

const FIXED = 1 / 60;
const _pose: TrajPose = { x: 0, y: 0, vx: 0, vy: 0, pitch: 0, speed: 0 };
const _p = new THREE.Vector3();

interface Timer {
  t: number;
  fn: () => void;
}

export class RocketSystem implements FeatureSystem, RocketHost, RocketApi {
  readonly name = 'rocket';
  readonly sites = new Map<string, LaunchSite>();
  kit: RocketKit | null = null;
  clouds!: Clouds;
  debris!: DebrisRain;
  clock = 0;
  private phases = new Map<string, number>();
  private timers: Timer[] = [];
  private marks: LiveMarks;
  private chip: HudButtonHandle | null = null;
  private chipText = '';
  private chipOn = false;
  private chipSite: StructureSite | null = null;
  private knownList: KnownSite[] = [];
  private knownT = -1e9;
  private markT = 0;
  private slowT = 0;
  private flat = false;
  private offs: (() => void)[] = [];
  private warm: THREE.Object3D[] = [];
  readonly stats = { live: 0, launches: 0, padBooms: 0, airBooms: 0, clouds: 0, debris: 0 };

  constructor(readonly ctx: GameContext) {
    this.marks = new LiveMarks(ctx, 2, 4);
  }

  get lowQ(): boolean {
    return this.ctx.quality.level === 'low';
  }

  init(): void {
    const ctx = this.ctx;
    const material = sharedStandard({ vertexColors: true, roughness: 0.55, metalness: 0.08 });
    const pk = plumeKit();
    this.kit = {
      material,
      complex: complexGeometry(),
      batchGeos: [
        stage1Geometry(), stage2Geometry(), stage3Geometry(), crawlerGeometry(),
        armGeometry(-LAYOUT.tower.x - LAYOUT.tower.hw - ROCKET_DIMS.r - 0.4),
        towerSectionGeometry(LAYOUT.tower.hw, LAYOUT.tower.h / LAYOUT.tower.n),
        hallSectionGeometry(LAYOUT.hall.hx, LAYOUT.hall.h / LAYOUT.hall.n, LAYOUT.hall.hz),
      ],
      plume: { geo: pk.geo, mat: pk.mat },
    };
    this.clouds = new Clouds();
    this.clouds.mesh.userData.noOriginShift = true;
    ctx.engine.scene.add(this.clouds.mesh);
    this.debris = new DebrisRain(ctx, debrisGeometry(), material);
    this.debris.mesh.userData.noOriginShift = true;
    ctx.engine.scene.add(this.debris.mesh);
    this.warmUp();
    const ev = ctx.events;
    this.offs.push(
      ev.on('originShift', (e) => {
        this.clouds.shift(e.delta.x, e.delta.z);
        this.debris.shift(e.delta.x, e.delta.z);
      }),
    );
    const off = ctx.damage?.onRestore?.((o) => this.onRestore(o));
    if (off) this.offs.push(off);
    try {
      this.chip = ctx.ui.addButton({
        id: 'rocket.countdown', slot: 'chip', label: '', icon: '🚀', modes: 'all', priority: 7,
        visible: () => this.chipOn,
        onPress: () => {
          if (this.chipSite) ctx.commands.run(`rocket go ${this.chipSite.key}`);
        },
      });
    } catch (err) {
      reportError('[rocket] chip failed', err);
    }
  }

  /** Programs compile at boot: the batch, the static mesh, the debris instances, the plume and the clouds. */
  private warmUp(): void {
    const ctx = this.ctx;
    const kit = this.kit!;
    try {
      warmMaterials(ctx, [
        { material: kit.material, shadow: true },
        { material: kit.material, instanced: true, shadow: true },
        { material: kit.plume.mat },
        { material: this.clouds.mesh.material as THREE.Material },
      ]);
      const b = new THREE.BatchedMesh(1, kit.batchGeos[2].getAttribute('position').count + 8, 0, kit.material);
      const id = b.addInstance(b.addGeometry(kit.batchGeos[2]));
      b.setMatrixAt(id, new THREE.Matrix4().makeTranslation(0, -900, 0));
      b.frustumCulled = false;
      b.castShadow = true;
      b.userData.warmup = true;
      b.userData.perfOwner = 'rocket';
      b.name = 'rocket-warm';
      ctx.engine.scene.add(b);
      this.warm.push(b);
    } catch (err) {
      reportError('[rocket] warm-up failed', err);
    }
  }

  // ─────────────────────────────── S01 builder ───────────────────────────────
  phaseOf(site: StructureSite): number {
    let ph = this.phases.get(site.key);
    if (ph === undefined) {
      ph = sitePhase(site, ROCKET.period);
      this.phases.set(site.key, ph);
    }
    return ph;
  }

  *build(site: StructureSite): Generator<void, StructureInstance | null, void> {
    if (!this.kit || site.type !== ROCKET_TYPE) return null;
    const old = this.sites.get(site.key);
    if (old) this.drop(old);
    const s = new LaunchSite(this, site, this.phaseOf(site));
    leakWatch.track(s, 'rocket.site');
    let done = false;
    try {
      this.ctx.engine.scene.add(s.root);
      yield* s.build(this.kit);
      this.sites.set(site.key, s);
      if (this.flat) s.setHidden(true);
      done = true;
      return {
        root: s.root,
        aimY: () => s.aimPoint()?.y ?? site.ay + 60,
        setHidden: (on: boolean) => s.setHidden(on || this.flat),
        dispose: () => this.drop(s),
      };
    } finally {
      if (!done) {
        try {
          s.dispose();
          leakWatch.released(s);
        } catch (err) {
          reportError('[rocket] abandoned build dispose failed', err);
        }
      }
    }
  }

  private drop(s: LaunchSite): void {
    if (this.sites.get(s.key) === s) this.sites.delete(s.key);
    // the phase survives (the cycle stays where it was); a destroyed pad comes back whole on the next build
    this.phases.set(s.key, s.phase);
    try {
      s.dispose();
    } catch (err) {
      reportError('[rocket] dispose failed', err);
    }
    leakWatch.released(s);
  }

  // ─────────────────────────────── host ───────────────────────────────
  onLiftoff(s: LaunchSite): void {
    this.stats.launches++;
    const p = s.local(0, LAYOUT.tableY, 0, new THREE.Vector3());
    this.ctx.events.emit('rocketLiftoff', { position: p, site: s.key });
  }

  onExplode(s: LaunchSite, where: 'pad' | 'air', p: THREE.Vector3): void {
    const ctx = this.ctx;
    if (where === 'pad') this.stats.padBooms++;
    else this.stats.airBooms++;
    const R = where === 'pad' ? ROCKET.padBlast.radius : ROCKET.airBlast.radius;
    ctx.events.emit('rocketExplode', { position: p.clone(), radius: R, site: s.key, where });
    const cam = ctx.engine.camera.position;
    const d = cam.distanceTo(p);
    if (d < 25000) ctx.events.emit('toast', { text: where === 'pad' ? `💥 PAD APOCALYPSE · ${s.name}` : `🚀💥 ROCKET DESTROYED IN FLIGHT · ${s.name}`, ms: 3200 });
    if (d < (where === 'pad' ? 7000 : 4000)) {
      const B = ROCKET.padBlast;
      ctx.game.holdTimeScale('rocket', where === 'pad' ? B.slowMo : 0.35);
      this.slowT = where === 'pad' ? B.slowS : 1.4;
      ctx.cameraRig.shake(where === 'pad' ? 1 : 0.6, 1.2);
      ctx.events.emit('vibrate', { pattern: [300, 80, 500] });
    }
    const o = ctx.origin.offset;
    this.marks.ring('blast', p.x + o.x, p.z + o.z, R * 2, where === 'pad' ? '💥 PAD' : '💥 ROCKET');
  }

  secondary(s: LaunchSite, list: { at: number; x: number; y: number; z: number; r: number }[]): void {
    for (const e of list)
      this.later(e.at, () => {
        if (!this.sites.has(s.key)) return;
        const p = s.local(e.x, e.y, e.z, new THREE.Vector3());
        try {
          this.ctx.fx.blast?.({ position: p, tier: 'huge', radius: e.r, fireball: e.r * 0.6, impulse: 26, source: 'rocket.secondary', sourceRef: s });
        } catch (err) {
          reportError('[rocket] secondary failed', err);
        }
      });
  }

  later(s: number, fn: () => void): void {
    this.timers.push({ t: s, fn });
  }

  private onRestore(o?: { near?: THREE.Vector3; radius?: number }): void {
    for (const s of this.sites.values()) {
      if (!s.deadPad) continue;
      if (o?.near && o.near.distanceTo(s.root.position) > (o.radius ?? 0) + 700) continue;
      s.restore(this.clock);
    }
  }

  // ─────────────────────────────── API ───────────────────────────────
  live(): { site: LaunchSite; dist: number }[] {
    const f = this.ctx.control?.active?.focus ?? this.ctx.engine.camera.position;
    const out: { site: LaunchSite; dist: number }[] = [];
    for (const s of this.sites.values()) {
      const dx = s.root.position.x - f.x, dz = s.root.position.z - f.z;
      out.push({ site: s, dist: Math.sqrt(dx * dx + dz * dz) });
    }
    return out.sort((a, b) => a.dist - b.dist);
  }

  known(r = 60000): KnownSite[] {
    const ctx = this.ctx;
    const f = ctx.control?.active?.focus ?? ctx.engine.camera.position;
    const fx = f.x + ctx.origin.offset.x, fz = f.z + ctx.origin.offset.z;
    let list: StructureSite[] = [];
    try {
      list = rocketSitesInRect(fx - r, fz - r, fx + r, fz + r, [], true);
      const seen = new Set(list.map((s) => s.key));
      for (const g of guaranteedStructureSites()) if (g.type === ROCKET_TYPE && !seen.has(g.key) && Math.abs(g.ax - fx) < r && Math.abs(g.az - fz) < r) list.push(g);
    } catch {
      return [];
    }
    return list.map((site) => ({ site, dist: Math.sqrt((site.ax - fx) ** 2 + (site.az - fz) ** 2) })).sort((a, b) => a.dist - b.dist);
  }

  tauOf(site: StructureSite): number {
    const live = this.sites.get(site.key);
    if (live) return live.tau;
    const P = ROCKET.period;
    const c = this.clock + this.phaseOf(site);
    return c - Math.floor(c / P) * P - LaunchSite.pre();
  }

  launchIn(site: StructureSite, s: number): void {
    const live = this.sites.get(site.key);
    if (live) {
      if (live.deadPad) live.restore(this.clock);
      live.setTau(this.clock, -s);
      this.phases.set(site.key, live.phase);
      return;
    }
    const P = ROCKET.period;
    let ph = -s + LaunchSite.pre() - this.clock;
    ph = ph - Math.floor(ph / P) * P;
    this.phases.set(site.key, ph);
  }

  /** The live rocket (flying first, else the nearest pad rocket): LOCAL aim point + velocity. */
  target(): { s: LaunchSite; p: THREE.Vector3; v: THREE.Vector3 } | null {
    let best: LaunchSite | null = null;
    let bd = Infinity;
    const f = this.ctx.engine.camera.position;
    for (const s of this.sites.values()) {
      const p = s.aimPoint();
      if (!p) continue;
      const d = p.distanceTo(f) - (s.flying ? 1e6 : 0);
      if (d < bd) {
        bd = d;
        best = s;
      }
    }
    if (!best) return null;
    return { s: best, p: best.aim, v: best.aimVel };
  }

  /**
   * ABSOLUTE lead point to ram the live rocket from LOCAL `from` at `speed` m/s: where the rocket will be when a
   * straight dash gets there (4 fixed-point iterations on the pure trajectory). Null when no rocket is live.
   */
  intercept(from: THREE.Vector3, speed: number, out: THREE.Vector3): THREE.Vector3 | null {
    const t = this.target();
    if (!t) return null;
    const o = this.ctx.origin.offset;
    const s = t.s;
    if (!s.flying) return out.set(t.p.x + o.x, t.p.y, t.p.z + o.z);
    let dt = t.p.distanceTo(from) / Math.max(60, speed);
    for (let k = 0; k < 4; k++) {
      trajectory(ROCKET, s.tau + dt, _pose);
      const k = ROCKET_DIMS.total * 0.6;
      _p.set(_pose.x + k * Math.sin(_pose.pitch), LAYOUT.tableY + _pose.y + k * Math.cos(_pose.pitch), 0).add(s.root.position);
      dt = Math.min(40, _p.distanceTo(from) / Math.max(60, speed));
    }
    return out.set(_p.x + o.x, _p.y, _p.z + o.z);
  }

  // ─────────────────────────────── loop ───────────────────────────────
  fixedUpdate(dt: number): void {
    this.clock += dt;
    if (this.flat) return;
    for (const s of this.sites.values()) {
      try {
        s.fixed(this.clock);
      } catch (err) {
        reportError(`[rocket] ${s.key} fixed failed`, err);
      }
    }
  }

  update(dt: number, alpha: number): void {
    const ctx = this.ctx;
    const flat = earthHidden(ctx);
    if (flat !== this.flat) {
      this.flat = flat;
      for (const s of this.sites.values()) s.setHidden(flat);
      if (flat) {
        this.clouds.clear();
        this.debris.clear();
      }
    }
    const vis = this.clock - (1 - (alpha || 0)) * FIXED;
    for (const s of this.sites.values()) {
      try {
        s.update(vis, dt);
      } catch (err) {
        reportError(`[rocket] ${s.key} update failed`, err);
      }
    }
    // one-shot timers (game time)
    if (this.timers.length) {
      for (let i = this.timers.length - 1; i >= 0; i--) {
        const tm = this.timers[i];
        tm.t -= dt;
        if (tm.t > 0) continue;
        this.timers.splice(i, 1);
        try {
          tm.fn();
        } catch (err) {
          reportError('[rocket] timer failed', err);
        }
      }
    }
    this.clouds.update(dt);
    this.debris.update(dt);
    if (this.slowT > 0) {
      this.slowT -= ctx.engine.realDt;
      if (this.slowT <= 0) ctx.game.holdTimeScale('rocket', null);
    }
    this.markT -= ctx.engine.realDt;
    if (this.markT <= 0) {
      this.markT = 0.25;
      this.refreshHud();
    }
    this.marks.update();
    this.stats.live = this.sites.size;
    this.stats.clouds = this.clouds.count;
    this.stats.debris = this.debris.count;
  }

  /** Countdown chip (nearest site ≤ chipRange) + the map marks of the sites within 30 km. 4 Hz. */
  private refreshHud(): void {
    const now = performance.now();
    if (now - this.knownT > 2000) {
      this.knownT = now;
      this.knownList = this.flat ? [] : this.known(32000);
    }
    let chip = '';
    let chipSite: StructureSite | null = null;
    for (const e of this.knownList) {
      const s = e.site;
      const live = this.sites.get(s.key);
      const tau = this.tauOf(s);
      const dead = live?.deadPad ?? false;
      let label: string;
      if (dead) label = '💥 destroyed';
      else if (tau < 0) label = tau >= -ROCKET.chipFrom ? `T-${Math.ceil(-tau)}` : `next ${fmtClock(-tau)}`;
      else if (tau < ROCKET.gone) label = live?.state() === 'destroyed in flight' ? '💥 lost' : tau < 8 ? 'LIFT-OFF' : `T+${Math.floor(tau)}`;
      else label = 'rolling out';
      this.marks.set(`rocket:${s.key}`, 'rocket', s.ax, s.az, 700, `🚀 ${s.name} · ${label}`);
      if (!chip && !dead && e.dist <= ROCKET.chipRange) {
        if (tau < 0 && tau >= -ROCKET.chipFrom) chip = `LAUNCH IN ${Math.ceil(-tau)} s`;
        else if (tau >= 0 && tau < 20 && live?.state() !== 'destroyed in flight') chip = tau < 6 ? 'LIFT-OFF!' : `T+${Math.floor(tau)} s`;
        if (chip) chipSite = s;
      }
    }
    this.chipOn = !!chip;
    this.chipSite = chipSite;
    if (chip !== this.chipText) {
      this.chipText = chip;
      this.chip?.setLabel(chip);
    }
  }

  dispose(): void {
    for (const off of this.offs) off();
    this.offs.length = 0;
    for (const s of Array.from(this.sites.values())) this.drop(s);
    this.ctx.game.holdTimeScale('rocket', null);
    this.marks.clearAll();
    this.chip?.remove();
    this.chip = null;
    this.timers.length = 0;
    this.clouds?.dispose();
    this.debris?.dispose();
    for (const o of this.warm) o.removeFromParent();
    this.warm.length = 0;
    if (this.kit) {
      this.kit.complex.dispose();
      for (const g of this.kit.batchGeos) g.dispose();
    }
  }
}

function fmtClock(s: number): string {
  const m = Math.floor(s / 60);
  return m > 0 ? `${m}:${String(Math.floor(s % 60)).padStart(2, '0')}` : `${Math.ceil(s)} s`;
}
