import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import { libMaterial } from '../../core/materials';
import { warmMaterials } from '../../core/warm';
import type { Ball } from './Ball';
import type { Crane } from './Crane';
import { CraneCab } from './CraneCab';
import { CrawlerCrane, type CrawlerGeos } from './CrawlerCrane';
import { CraneDraw } from './Draw';
import { CRANES } from './config';
import { crawlerBaseGeo, crawlerBoomGeo, crawlerHouseGeo } from './geo';
import type { CraneKind, CraneSiteInfo, CraneSiteSpec, ICranes } from './types';

const _o = new THREE.Object3D();
const _f = new THREE.Vector3();

/**
 * Y06 · Wrecking-ball cranes (feature `cranes`, slot postCamera: the cab writes the camera after the rig). Owns every
 * crane (spawned or on a site), the free (cut) balls, the shared instanced draw of balls / hooks / cables / links, the
 * simulation budget (≤ maxSim cranes within simRadius, the operated one first), D01 restore and origin shifts.
 */
export class CraneSystem implements FeatureSystem, ICranes {
  readonly name = 'cranes';
  readonly cranes: Crane[] = [];
  readonly free: Ball[] = [];
  readonly draw: CraneDraw;
  readonly cab: CraneCab;
  private nextId = 1;
  private simT = 0;
  private offs: (() => void)[] = [];
  private crawlerGeos: CrawlerGeos | null = null;
  readonly siteList: CraneSiteInfo[] = [];
  cuts = 0;
  bestFlight = 0;

  constructor(readonly ctx: GameContext) {
    ctx.cranes = this;
    this.draw = new CraneDraw(ctx);
    this.cab = new CraneCab(ctx, {
      nearest: (k, at, r) => this.nearest(k, at, r),
      spawn: (k, x, z, yaw) => this.spawn(k, x, z, yaw),
      groundAt: (x, z) => this.groundAt(x, z),
    });
  }

  get sites(): readonly CraneSiteInfo[] {
    return this.siteList;
  }

  init(): void {
    const ctx = this.ctx;
    this.draw.init();
    const mat = libMaterial('vc.flat', ctx);
    warmMaterials(ctx, [{ material: mat, shadow: true }]);
    this.offs.push(
      ctx.events.on('originShift', ({ delta }) => {
        for (const c of this.cranes) c.originShift(delta.x, delta.z);
        for (const b of this.free) b.originShift(delta.x, delta.z);
        this.cab.originShift(delta.x, delta.z);
      }),
      ctx.events.on('physicsBudget.cleanup', () => this.clearFree()),
    );
    const dmg = ctx.damage;
    if (dmg) this.offs.push(dmg.onRestore((o) => this.restoreAll(o?.near, o?.radius)));
  }

  groundAt(x: number, z: number): number {
    try {
      const g = this.ctx.world.groundHeightAt(x, z);
      return Number.isFinite(g) ? g : 0;
    } catch {
      return 0;
    }
  }

  private geosCrawler(): CrawlerGeos {
    return (this.crawlerGeos ??= { base: crawlerBaseGeo(), house: crawlerHouseGeo(), boom: crawlerBoomGeo(CRANES.crawler.boomLen), mat: libMaterial('vc.flat', this.ctx) });
  }

  // ─────────────────────────────── cranes ───────────────────────────────
  spawn(kind: CraneKind, x: number, z: number, yaw: number, site = -1): Crane | null {
    // standalone cranes: at most 3 of each kind (the oldest one not operated goes)
    if (site < 0) {
      const mine = this.cranes.filter((c) => c.kind === kind && c.site < 0 && !c.operated);
      if (mine.length >= 3) this.removeCrane(mine[0]);
    }
    let c: Crane | null = null;
    if (kind === 'crawler') c = new CrawlerCrane(this.ctx, this.nextId++, site, x, z, yaw, (b) => this.addFree(b), this.geosCrawler());
    if (!c) return null;
    this.cranes.push(c);
    return c;
  }

  nearest(kind: CraneKind | null, at: THREE.Vector3, r: number): Crane | null {
    let best: Crane | null = null;
    let bd = r * r;
    for (const c of this.cranes) {
      if (kind && c.kind !== kind) continue;
      const d = c.position.distanceToSquared(at);
      if (d < bd) {
        bd = d;
        best = c;
      }
    }
    return best;
  }

  removeCrane(c: Crane): void {
    const i = this.cranes.indexOf(c);
    if (i < 0) return;
    this.cranes.splice(i, 1);
    this.cab.forget(c);
    c.remove();
  }

  private addFree(b: Ball): void {
    this.cuts++;
    this.free.push(b);
    while (this.free.length > Math.max(1, CRANES.ball.freeMax | 0)) this.free.shift()!.remove();
  }

  private clearFree(): void {
    for (const b of this.free) b.remove();
    this.free.length = 0;
  }

  restoreAll(near?: THREE.Vector3, radius?: number): void {
    const r2 = radius ? radius * radius : Infinity;
    for (const c of this.cranes) if (!near || c.position.distanceToSquared(near) <= r2) c.restore();
    for (let i = this.free.length - 1; i >= 0; i--) {
      const b = this.free[i];
      if (near && b.pos.distanceToSquared(near) > r2) continue;
      b.remove();
      this.free.splice(i, 1);
    }
  }

  // ─────────────────────────────── sites (slice C) ───────────────────────────────
  addSite(spec: CraneSiteSpec): number {
    void spec;
    return -1;
  }

  removeSite(id: number): void {
    void id;
  }

  // ─────────────────────────────── loop ───────────────────────────────
  private focus(out: THREE.Vector3): THREE.Vector3 {
    const f = this.ctx.control?.active?.focus;
    return f ? out.copy(f) : out.copy(this.ctx.engine.camera.position);
  }

  /** ≤ maxSim cranes simulate (the operated one first), only within simRadius. */
  private pickSim(): void {
    const f = this.focus(_f);
    const R2 = CRANES.simRadius * CRANES.simRadius;
    const list = this.cranes.slice().sort((a, b) => (a.operated ? -1 : 0) - (b.operated ? -1 : 0) || a.position.distanceToSquared(f) - b.position.distanceToSquared(f));
    let n = 0;
    for (const c of list) {
      const on = c.operated || (n < CRANES.maxSim && c.position.distanceToSquared(f) <= R2);
      if (on) n++;
      c.setSim(on);
    }
  }

  fixedUpdate(dt: number): void {
    if ((this.simT -= dt) <= 0) {
      this.simT = 0.5;
      this.pickSim();
    }
    for (const c of this.cranes) c.fixedUpdate(dt);
    for (let i = this.free.length - 1; i >= 0; i--) {
      const b = this.free[i];
      if (!b.fixedUpdate(dt)) {
        this.free.splice(i, 1);
        continue;
      }
      if (b.flight > this.bestFlight) this.bestFlight = b.flight;
    }
  }

  postStep(): void {
    for (const c of this.cranes) c.postStep();
    for (const b of this.free) b.postStep();
  }

  update(dt: number, alpha: number): void {
    const d = this.draw;
    d.begin();
    for (const c of this.cranes) c.update(dt, alpha, d);
    for (const b of this.free) {
      if (!b.body) continue;
      b.sync(alpha, _o);
      d.ball(b.pos, b.quat, b.R);
    }
    d.end();
    this.cab.update(this.ctx.engine.realDt);
  }

  dispose(): void {
    for (const o of this.offs) o();
    this.offs.length = 0;
    for (const c of this.cranes.slice()) this.removeCrane(c);
    this.clearFree();
    this.draw.dispose();
    const g = this.crawlerGeos;
    if (g) for (const x of [g.base, g.house, g.boom]) x.dispose();
    this.crawlerGeos = null;
    if (this.ctx.cranes === this) this.ctx.cranes = undefined;
  }
}
