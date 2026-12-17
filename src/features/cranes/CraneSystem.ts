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
import { blockGeo, bundleGeo, crawlerBaseGeo, crawlerBoomGeo, crawlerHouseGeo, footingGeo, mastSegGeo, towerTopGeo, trolleyGeo } from './geo';
import RAPIER from '@dimforge/rapier3d-compat';
import { BodyInterpolator, G, groups } from '../../core/Physics';
import { thudSound } from '../absurd/sound';
import { TowerCrane, type Load, type TowerGeos } from './TowerCrane';
import { createSiteShared, Site, type SiteShared } from './Site';
import { pickCraneLot } from './lot';
import { hash32 } from '../../core/rng';
import type { CraneKind, CraneSiteInfo, CraneSiteSpec, ICranes } from './types';

const _o = new THREE.Object3D();
const _f = new THREE.Vector3();
const _rv = { x: 0, y: 0, z: 0 };
const _rt = { x: 0, y: 0, z: 0 };
const _lp = new THREE.Vector3();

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
  private towerGeos: TowerGeos | null = null;
  /** Site loads (blocks, bundles) and released loads being watched for their landing. */
  readonly loads: Load[] = [];
  private readonly drops: Load[] = [];
  carKills = 0;
  readonly siteList: Site[] = [];
  private siteShared: SiteShared | null = null;
  private nextSite = 1;
  private claimedLot = -1;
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
        for (const s of this.siteList) s.originShift(delta.x, delta.z);
        this.cab.originShift(delta.x, delta.z);
      }),
      ctx.events.on('physicsBudget.cleanup', () => this.clearFree()),
    );
    const dmg = ctx.damage;
    if (dmg) this.offs.push(dmg.onRestore((o) => this.restoreAll(o?.near, o?.radius)));
    // the start city's construction site (built in a task slice: merges, ~45 colliders, the D03 skeleton)
    ctx.tasks.enqueue('cranes.site', () => void this.claimStartCity());
  }

  private claimStartCity(): void {
    const ctx = this.ctx;
    const data = ctx.world?.data;
    const claim = pickCraneLot(data);
    if (!claim || !data) return;
    const lot = claim.lot;
    this.claimedLot = lot.id;
    try {
      ctx.world.setBuildingHidden?.(lot.id, true);
    } catch {
      /* world hook missing */
    }
    this.claimLot = lot;
    this.offLotCollider();
    // the site's front (+Z) faces the target building: the lot axis closest to it
    const t = claim.target;
    let w = lot.w, d = lot.d, yaw = lot.yaw;
    if (t) {
      const c = Math.cos(lot.yaw), sn = Math.sin(lot.yaw);
      const axes = [
        { nx: sn, nz: c, yaw: lot.yaw, w: lot.w, d: lot.d },
        { nx: -sn, nz: -c, yaw: lot.yaw + Math.PI, w: lot.w, d: lot.d },
        { nx: c, nz: -sn, yaw: lot.yaw + Math.PI / 2, w: lot.d, d: lot.w },
        { nx: -c, nz: sn, yaw: lot.yaw - Math.PI / 2, w: lot.d, d: lot.w },
      ];
      const dx = t.x - lot.x, dz = t.z - lot.z;
      let best = axes[0], bd = -Infinity;
      for (const a of axes) {
        const dot = a.nx * dx + a.nz * dz;
        if (dot > bd) (bd = dot), (best = a);
      }
      w = best.w;
      d = best.d;
      yaw = best.yaw;
    }
    this.makeSite(new THREE.Vector3(lot.x, lot.y, lot.z), yaw, Math.min(w, 60), Math.min(d, 45), hash32(data.seed ?? 1, lot.id), t ? new THREE.Vector3(t.x, t.y, t.z) : null);
  }

  private claimLot: { id: number; x: number; y: number; z: number; h: number } | null = null;
  private lotT = 0;

  /** The claimed lot's own building collider goes (it streams: checked again every 2 s; Z05 rebuilds it disabled). */
  private offLotCollider(): void {
    const lot = this.claimLot;
    if (!lot) return;
    const ctx = this.ctx;
    let hit: import('@dimforge/rapier3d-compat').Collider | null = null;
    try {
      ctx.physics.world.intersectionsWithPoint({ x: lot.x, y: lot.y + Math.min(lot.h * 0.5, 3), z: lot.z }, (col) => {
        const tag = ctx.physics.tagOf(col.handle);
        if (tag && tag.kind === 'building' && tag.id === lot.id && col.isEnabled()) {
          hit = col;
          return false;
        }
        return true;
      });
    } catch {
      hit = null;
    }
    // act after the query (no wasm re-entry from its callback)
    (hit as import('@dimforge/rapier3d-compat').Collider | null)?.setEnabled(false);
  }

  private makeSite(pos: THREE.Vector3, yaw: number, w: number, d: number, seed: number, target: THREE.Vector3 | null, name?: string): number {
    const id = this.nextSite++;
    const sh = (this.siteShared ??= createSiteShared(libMaterial('vc.flat', this.ctx)));
    const site = new Site(this.ctx, id, pos, yaw, w, d, seed, target, {
      spawnCrane: (k, x, z, y, s) => this.spawn(k, x, z, y, s),
      removeCrane: (c) => this.removeCrane(c),
      makeLoad: (k, x, y, z, yw) => this.makeLoad(k, x, y, z, yw),
      removeLoad: (l) => {
        const i = this.loads.indexOf(l);
        if (i >= 0) this.dropLoad(i);
      },
    }, sh, name);
    this.siteList.push(site);
    return id;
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

  private geosTower(): TowerGeos {
    const T = CRANES.tower;
    return (this.towerGeos ??= {
      seg: mastSegGeo(T.mastH / T.segs), top: towerTopGeo(T.jib, T.counterJib), trolley: trolleyGeo(), footing: footingGeo(),
      block: blockGeo(), bundle: bundleGeo(), mat: libMaterial('vc.flat', this.ctx),
    });
  }

  // ─────────────────────────────── loads ───────────────────────────────
  makeLoad(kind: 'block' | 'bundle', x: number, y: number, z: number, yaw: number): Load | null {
    const T = CRANES.tower;
    if (this.loads.length >= 10) {
      const old = this.loads.findIndex((l) => !this.onHook(l));
      if (old < 0) return null;
      this.dropLoad(old);
    }
    const g = this.geosTower();
    const world = this.ctx.physics.world;
    const q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), yaw);
    const body = world.createRigidBody(
      RAPIER.RigidBodyDesc.dynamic().setTranslation(x, y, z).setRotation({ x: q.x, y: q.y, z: q.z, w: q.w }).setCanSleep(true).setCcdEnabled(true).setAdditionalSolverIterations(2),
    );
    const block = kind === 'block';
    const c = world.createCollider(
      (block ? RAPIER.ColliderDesc.cuboid(1.2, 0.8, 0.8) : RAPIER.ColliderDesc.cuboid(0.7, 0.45, 4))
        .setMass(block ? T.blockMass : T.bundleMass).setFriction(0.7).setCollisionGroups(groups(G.DEBRIS, G.ALL)),
      body,
    );
    this.ctx.physics.tag(c, { kind: 'debris', material: block ? 'concrete' : 'metal', data: { cranes: kind } });
    const mesh = new THREE.Mesh(block ? g.block : g.bundle, g.mat);
    mesh.name = `cranes.${kind}`;
    mesh.userData.owner = 'cranes';
    mesh.castShadow = true;
    mesh.position.set(x, y, z);
    mesh.quaternion.copy(q);
    this.ctx.engine.scene.add(mesh);
    const interp = new BodyInterpolator();
    interp.reset(body);
    const l: Load = { kind, body, mesh, fleet: null, interp, top: block ? 0.8 : 0.45, dropT: 0, prevVy: 0, fallFrom: 0 };
    this.loads.push(l);
    return l;
  }

  private onHook(l: Load): boolean {
    for (const c of this.cranes) if (c instanceof TowerCrane && c.load === l) return true;
    return false;
  }

  loadsNear(x: number, y: number, z: number, r: number): Load | null {
    let best: Load | null = null;
    let bd = r * r;
    for (const l of this.loads) {
      if (this.onHook(l)) continue;
      const t = l.body.translation(_rt);
      const d = (t.x - x) ** 2 + (t.y - y) ** 2 + (t.z - z) ** 2;
      if (d < bd) {
        bd = d;
        best = l;
      }
    }
    return best;
  }

  private dropLoad(i: number): void {
    const l = this.loads[i];
    this.loads.splice(i, 1);
    const j = this.drops.indexOf(l);
    if (j >= 0) this.drops.splice(j, 1);
    if (this.ctx.physics.world.getRigidBody(l.body.handle)) this.ctx.physics.removeBody(l.body);
    l.mesh?.removeFromParent();
  }

  dropped(l: Load): void {
    if (!this.drops.includes(l)) this.drops.push(l);
  }

  /** Released loads: a hard landing (fell ≥ ~25 m) crushes what is under it; a car blows up. */
  private watchDrops(dt: number): void {
    const T = CRANES.tower;
    const world = this.ctx.physics.world;
    for (let i = this.loads.length - 1; i >= 0; i--) if (!world.getRigidBody(this.loads[i].body.handle)) this.dropLoad(i);
    for (let i = this.drops.length - 1; i >= 0; i--) {
      const l = this.drops[i];
      if (!world.getRigidBody(l.body.handle) || (l.fleet && !l.fleet.alive) || (l.dropT -= dt) <= 0) {
        this.drops.splice(i, 1);
        continue;
      }
      const vy = l.body.linvel(_rv).y;
      if (l.prevVy < -T.dropKill && vy - l.prevVy > 8) {
        this.drops.splice(i, 1);
        this.landed(l, -l.prevVy);
        continue;
      }
      l.prevVy = vy;
    }
  }

  private landed(l: Load, speed: number): void {
    const ctx = this.ctx;
    const t = l.body.translation(_rt);
    const at = _lp.set(t.x, t.y, t.z);
    const mt = l.body.mass() / 1000;
    if (l.fleet) {
      this.carKills++;
      try {
        l.fleet.explode();
      } catch {
        /* fleet */
      }
    }
    try {
      ctx.damage?.apply({ position: at, radius: l.kind === 'bundle' ? 5 : 4, impulse: Math.min(200, speed * Math.sqrt(Math.max(0.5, mt)) * 1.4), kind: 'crush', source: 'cranes.drop', sourceRef: l, noDedupe: true });
    } catch {
      /* damage optional */
    }
    ctx.fx.dust(at, 2.6, 0xd9d2c5);
    thudSound(ctx, 1);
    const d = ctx.engine.camera.position.distanceTo(at);
    if (d < 150) ctx.cameraRig.shake(Math.min(1, speed / 30) * (1 - d / 150), 0.5);
    ctx.events.emit('bigMoment', { position: at.clone(), score: 1.4, kind: 'craneDrop', radius: 15 });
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
    else c = new TowerCrane(this.ctx, this.nextId++, site, x, z, yaw, this, this.geosTower());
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
    for (const s of this.siteList) if (!near || s.position.distanceToSquared(near) <= r2) s.restore();
    for (let i = this.free.length - 1; i >= 0; i--) {
      const b = this.free[i];
      if (near && b.pos.distanceToSquared(near) > r2) continue;
      b.remove();
      this.free.splice(i, 1);
    }
  }

  // ─────────────────────────────── sites (slice C) ───────────────────────────────
  addSite(spec: CraneSiteSpec): number {
    if (this.siteList.length >= 12) return -1;
    const p = spec.position.clone();
    p.y = this.groundAt(p.x, p.z);
    const seed = spec.seed ?? hash32(Math.round(p.x + this.ctx.origin.offset.x), Math.round(p.z + this.ctx.origin.offset.z));
    // the crawler faces the tallest D02 building within 70 m, if any
    let target: THREE.Vector3 | null = null;
    try {
      const o = this.ctx.origin.offset;
      const lots = (this.ctx.cityDamage as unknown as { lots?(): { ax: number; az: number; y: number; top: number; ruined: boolean }[] } | undefined)?.lots?.() ?? [];
      let th = 10;
      for (const l of lots) {
        const dx = l.ax - o.x - p.x, dz = l.az - o.z - p.z;
        if (!l.ruined && l.top > th && dx * dx + dz * dz < 70 * 70) {
          th = l.top;
          target = new THREE.Vector3(l.ax - o.x, l.y, l.az - o.z);
        }
      }
    } catch {
      target = null;
    }
    return this.makeSite(p, spec.yaw, spec.w ?? 60, spec.d ?? 45, seed, target, spec.name);
  }

  removeSite(id: number): void {
    const i = this.siteList.findIndex((s) => s.id === id);
    if (i < 0) return;
    const s = this.siteList[i];
    this.siteList.splice(i, 1);
    s.remove();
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
    if (this.claimLot && (this.lotT -= dt) <= 0) {
      this.lotT = 2;
      this.offLotCollider();
    }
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
    this.watchDrops(dt);
  }

  postStep(): void {
    for (const c of this.cranes) c.postStep();
    for (const b of this.free) b.postStep();
    for (const l of this.loads) l.interp?.capture(l.body);
    for (const s of this.siteList) s.postStep();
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
    for (const l of this.loads) if (l.mesh && l.interp) l.interp.apply(l.mesh, alpha);
    for (const s of this.siteList) s.update(alpha);
    d.end();
    this.cab.update(this.ctx.engine.realDt);
  }

  dispose(): void {
    for (const o of this.offs) o();
    this.offs.length = 0;
    this.ctx.tasks.cancel('cranes.site');
    for (const s of this.siteList) s.remove();
    this.siteList.length = 0;
    if (this.claimedLot >= 0) this.ctx.world?.setBuildingHidden?.(this.claimedLot, false);
    for (const c of this.cranes.slice()) this.removeCrane(c);
    this.clearFree();
    while (this.loads.length) this.dropLoad(this.loads.length - 1);
    this.draw.dispose();
    const t = this.towerGeos;
    if (t) for (const x of [t.seg, t.top, t.trolley, t.footing, t.block, t.bundle]) x.dispose();
    this.towerGeos = null;
    const sh = this.siteShared;
    if (sh) for (const x of [sh.column, sh.cabin, sh.pipe, sh.beam]) x.dispose();
    this.siteShared = null;
    const g = this.crawlerGeos;
    if (g) for (const x of [g.base, g.house, g.boom]) x.dispose();
    this.crawlerGeos = null;
    if (this.ctx.cranes === this) this.ctx.cranes = undefined;
  }
}
