import * as THREE from 'three';
import type RAPIER from '@dimforge/rapier3d-compat';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import type { Handoff } from '../../game/registry';
import { warmMaterials } from '../../core/warm';
import { cloneBuild, type CarBuild } from '../../vehicle/CarBuild';
import { setNextBecome } from '../fleet/playable';
import { colorName } from '../../vehicle/customization/palette';
import { showroomCommand } from './agent';
import { SHOWROOM } from './config';
import { createShared, disposeShared } from './geometry';
import { pickShowroomLot } from './lot';
import { Showroom, type SiteShared } from './Showroom';
import type { IShowrooms, ShowroomSiteInfo, ShowroomSiteSpec } from './types';
import { TownShowrooms } from './towns';
import type { TownLayout } from '../towns/gen';
import { leakWatch } from '../../core/leakWatch';

/**
 * S04 · Showroom sites (`ctx.showrooms`): the start-city dealership (claims the lot nearest CityData.garage: its
 * instances hidden, its collider off, D02 leaves it alone through `pickShowroomLot`), `addSite` for S05 towns, display
 * cars streamed in / out by distance, the front-glass smash (panes break just before the car reaches them when it is
 * fast enough, else the glass holds), the service-door prompt (F / INTERACT / SHOWROOM), the paint booth and the
 * garage drive-out.
 */

export const NAMES = ['Lakeside Motors', 'Corvan Gallery', 'Ferro & Sons', 'Aurelia House', 'Kestrel Motorworks', 'Solano Auto Salon', 'Tundra Trucks & Co', 'Pelican Wheels', 'Marlin Motor Hall', 'Rook Brothers', 'Elara Studio', 'Dunmore Autos'];
const PALETTE = ['#ff7a6b', '#ffb38a', '#9ee0c8', '#5cc8d6', '#b8a6e8', '#ffe39a', '#fff4e0', '#8fd0ec', '#2aa3c4', '#146c94', '#4f9a5a', '#ff4fa3', '#1d2233', '#f3dcb2'];

const _h: Handoff = { position: new THREE.Vector3(), velocity: new THREE.Vector3(), yaw: 0, pitch: 0, agl: 0, grounded: true };
const _hp = new THREE.Vector3();
const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _lv = { x: 0, y: 0, z: 0 };

export class ShowroomSystem implements FeatureSystem, IShowrooms {
  readonly name = 'showrooms';
  private list: Showroom[] = [];
  private shared: SiteShared | null = null;
  private nextId = 1;
  private offs: (() => void)[] = [];
  /** The site the player may enter right now (door / hall, slow, in a car). */
  candidate: Showroom | null = null;
  /** The site the garage was opened from (drive-out pose). */
  openSite: Showroom | null = null;
  private boothIn: Showroom | null = null;
  private claimedLot = -1;
  private hot: Showroom | null = null;
  lastSmash = 0;
  private pendingMounts: string | null = null;
  private mountsWait = 0;
  paints = 0;

  constructor(private ctx: GameContext) {
    this.towns = new TownShowrooms(ctx, (spec, door) => this.make(spec, door), (id) => this.removeSite(id));
    ctx.showrooms = this;
    ctx.carInteract = () => this.interact();
    ctx.ui.addButton({
      id: 'showrooms.enter', slot: 'context', label: 'SHOWROOM', icon: '🚘', modes: ['car'], priority: 3, action: 'interact',
      visible: () => !!this.candidate,
      onPress: () => this.interact(),
    });
  }

  get sites(): readonly ShowroomSiteInfo[] {
    return this.list;
  }

  init(): void {
    const ctx = this.ctx;
    this.shared = createShared();
    try {
      warmMaterials(ctx, [
        { material: this.shared.shellMat, shadow: true },
        { material: this.shared.paneMat, instanced: true },
        { material: this.shared.platMat, instanced: true },
        { material: this.shared.doorMat, instanced: true },
      ]);
    } catch {
      /* warm-up is optional */
    }
    this.offs.push(
      ctx.events.on('originShift', ({ delta }) => {
        for (const s of this.list) s.position.sub(delta);
      }),
    );
    const dmg = ctx.damage;
    if (dmg) this.offs.push(dmg.onRestore((o) => this.restore(o?.near, o?.radius)));
    this.claimStartCity();
    // S04-b: one showroom per S05 town (the towns system asks claimTown while it builds, then says loaded)
    this.offs.push(
      // the hall is built in its own task turn (merges + colliders + the sign canvas: not inside the towns' slice)
      ctx.events.on('towns.loaded', ({ key }) => void ctx.tasks.enqueue('showrooms.towns', () => this.towns.loaded(key))),
      ctx.events.on('towns.unloaded', ({ key }) => this.towns.unloaded(key)),
    );
  }

  private towns: TownShowrooms;

  claimTown(layout: TownLayout): number[] {
    return this.shared ? this.towns.claim(layout) : [];
  }

  // ───────────────────────────── sites ─────────────────────────────
  private claimStartCity(): void {
    const ctx = this.ctx;
    const data = ctx.world?.data;
    const claim = pickShowroomLot(data);
    if (!claim || !data) return;
    const lot = claim.lot;
    this.claimedLot = lot.id;
    try {
      ctx.world.setBuildingHidden?.(lot.id, true);
    } catch {
      /* world hook missing: the hall overlaps the old building */
    }
    this.lotCollider(lot.id, lot.x, lot.y, lot.z, lot.h)?.setEnabled(false);
    // service door on the side with more room (no other lot within 7 m of it)
    const c = Math.cos(claim.yaw), s = Math.sin(claim.yaw);
    const W = THREE.MathUtils.clamp(claim.w, SHOWROOM.minW, SHOWROOM.maxW);
    const D = THREE.MathUtils.clamp(claim.d, SHOWROOM.minD, SHOWROOM.maxD);
    const free = (side: number) => {
      const lx = side * (W / 2 + 6), lz = -D / 2;
      const x = claim.x + lx * c + lz * s, z = claim.z - lx * s + lz * c;
      for (const b of data.buildings) {
        if (b.id === lot.id) continue;
        if (Math.abs(x - b.x) < b.w / 2 + 2 && Math.abs(z - b.z) < b.d / 2 + 2) return false;
        if (Math.abs(x - b.x) < b.d / 2 + 2 && Math.abs(z - b.z) < b.w / 2 + 2 && Math.abs(Math.sin(b.yaw)) > 0.5) return false;
      }
      return true;
    };
    const side = free(1) || !free(-1) ? 1 : -1;
    const seed = (ctx.world.data.seed ?? 1) * 13 + lot.id;
    this.make({ position: new THREE.Vector3(claim.x, claim.y, claim.z), yaw: claim.yaw, name: 'Coastline Motors', seed, w: claim.w, d: claim.d }, side);
  }

  /** The world's own collider of a city lot (the same lookup D02's city set does). */
  private lotCollider(id: number, x: number, y: number, z: number, h: number): RAPIER.Collider | null {
    const phys = this.ctx.physics;
    let found: RAPIER.Collider | null = null;
    try {
      phys.world.intersectionsWithPoint({ x, y: y + Math.min(h * 0.5, 3), z }, (col) => {
        const tag = phys.tagOf(col.handle);
        if (tag && tag.kind === 'building' && tag.id === id && !(tag.data as { showroom?: number } | undefined)?.showroom) {
          found = col;
          return false;
        }
        return true;
      });
    } catch {
      found = null;
    }
    return found;
  }

  private make(spec: ShowroomSiteSpec, side = 1): Showroom | null {
    if (!this.shared) return null;
    const id = this.nextId++;
    const seed = spec.seed ?? id * 977;
    const name = spec.name ?? NAMES[Math.abs(seed) % NAMES.length];
    try {
      const s = new Showroom(this.ctx, id, name, seed, spec.position, spec.yaw, spec.w ?? 36, spec.d ?? 22, this.shared, side, spec.plinth ?? 0, spec.step ?? 0);
      this.list.push(leakWatch.track(s, 'showrooms.site'));
      return s;
    } catch (err) {
      console.error('[showrooms] site failed', err);
      return null;
    }
  }

  addSite(spec: ShowroomSiteSpec): ShowroomSiteInfo | null {
    return this.make(spec);
  }

  removeSite(id: number): void {
    const i = this.list.findIndex((s) => s.id === id);
    if (i < 0) return;
    const s = this.list.splice(i, 1)[0];
    if (this.hot === s) this.hot = null;
    if (this.candidate === s) this.candidate = null;
    if (this.openSite === s) this.openSite = null;
    if (this.boothIn === s) this.boothIn = null;
    s.dispose();
    leakWatch.released(s);
  }

  nearest(p: THREE.Vector3): Showroom | null {
    let best: Showroom | null = null, bd = Infinity;
    for (const s of this.list) {
      const d = s.position.distanceToSquared(p);
      if (d < bd) (bd = d), (best = s);
    }
    return best;
  }

  byName(q: string): Showroom | null {
    const w = q.toLowerCase().trim();
    if (!w) return null;
    const n = Number(w);
    if (Number.isFinite(n)) return this.list.find((s) => s.id === n) ?? this.list[n - 1] ?? null;
    return this.list.find((s) => s.name.toLowerCase().includes(w)) ?? null;
  }

  /** Lot id the start-city showroom took (D02 skips it). */
  get claimed(): number {
    return this.claimedLot;
  }

  // ───────────────────────────── frame ─────────────────────────────
  update(dt: number): void {
    const ctx = this.ctx;
    if (this.pendingMounts && --this.mountsWait <= 0) this.boltMounts();
    if (!this.list.length) return;
    const C = SHOWROOM;
    const driving = ctx.game.state === 'driving';
    const h = driving ? ctx.control.handoff(_h) : _h;
    if (!driving) {
      _h.position.copy(ctx.engine.camera.position);
      _h.velocity.set(0, 0, 0);
    }
    const p = h.position;
    const inCar = driving && ctx.game.mode === 'car' && ctx.vehicle.active && !ctx.vehicle.state.exploded;
    this.candidate = null;
    this.hot = null;
    let hotD = Infinity;
    for (const s of this.list) {
      const d = s.position.distanceTo(p);
      s.setInterior(d < C.hideDist);
      if (d < C.carsIn && !s.carsOn) s.spawnCars();
      else if (d > C.carsOut && s.hasCars) s.despawnCars();
      if (d < C.hideDist) {
        s.toHall(p.x, p.y, p.z, _hp);
        const B = s.booth;
        const bx = THREE.MathUtils.clamp(_hp.x, B.x0, B.x1), bz = THREE.MathUtils.clamp(_hp.z, B.z0, B.z1);
        const near = inCar && (_hp.x - bx) ** 2 + (_hp.z - bz) ** 2 < C.boothOpen * C.boothOpen && Math.abs(_hp.y) < 4;
        s.update(dt, near);
      }
      if (d < hotD) (hotD = d), (this.hot = s);
    }
    const s = this.hot;
    if (!s || hotD > 160 || !driving) {
      this.boothIn = null;
      return;
    }
    s.toHall(p.x, p.y, p.z, _hp);
    // ── the glass: the player (any mode: cars, the hero, a plane) ──
    let hl = 1, hw = 0.8, ht = 1.8;
    if (ctx.game.mode === 'car' && ctx.vehicle.active) {
      const st = ctx.vehicle.state as { rigLength?: number; rigHeight?: number };
      const dims = ctx.vehicle.visual?.dims;
      hl = (st.rigLength ?? (dims ? dims.halfExtents.z * 2 : 4.6)) / 2;
      hw = dims ? dims.halfExtents.x : 1;
      ht = st.rigHeight ?? (dims ? dims.halfExtents.y * 2 + 0.4 : 1.6);
    }
    this.glassCheck(s, _hp, h.velocity, hl, hw, ht);
    // ── the display cars flying into the glass from inside ──
    for (const q of s.platforms) {
      const b = q.car?.body;
      if (!b || !q.car!.alive || b.isSleeping()) continue;
      const t = q.car!.position;
      s.toHall(t.x, t.y, t.z, _v);
      if (_v.z < -6 || _v.z > 6) continue;
      const lv = b.linvel(_lv);
      _v2.set(lv.x, lv.y, lv.z);
      this.glassCheck(s, _v, _v2, 2.3, 1, 1.6);
    }
    // ── door / hall prompt + paint booth (cars only) ──
    if (inCar) {
      const kmh = ctx.vehicle.state.speedKmh;
      if (Math.abs(kmh) < C.enterKmh && (s.inDoor(_hp) || s.inHall(_hp))) this.candidate = s;
      const inB = s.inBooth(_hp);
      if (inB && this.boothIn !== s) this.paint(s);
      this.boothIn = inB ? s : null;
    } else this.boothIn = null;
  }

  /** A body at hall point hp moving at v (world): break the panes it is about to go through. */
  private glassCheck(s: Showroom, hp: THREE.Vector3, v: THREE.Vector3, hl: number, hw: number, ht: number): void {
    const C = SHOWROOM;
    if (Math.abs(hp.x) > s.W / 2 + hw || hp.y > s.H) return;
    s.dirToWorld(0, 1, _v);
    const vz = v.x * _v.x + v.z * _v.z;
    const lead = Math.abs(vz) * 0.12 + 0.3;
    const toward = (hp.z > 0 && vz < -C.breakSpeed && hp.z - hl < lead && hp.z > -hl) || (hp.z < 0 && vz > C.breakSpeed && -hp.z - hl < lead && hp.z < hl);
    if (!toward) return;
    s.dirToWorld(1, 0, _v2);
    const vx = v.x * _v2.x + v.z * _v2.z;
    const speed = v.length();
    const r = (Math.abs(vz) - C.breakSpeed) * C.breakRadiusPerMs;
    const sk = vx * 0.08; // a skidding car sweeps sideways
    const x0 = hp.x - hw - r + Math.min(0, sk), x1 = hp.x + hw + r + Math.max(0, sk);
    const n = s.breakRange(x0, x1, hp.y + ht + r * 0.45, v, speed);
    if (n <= 0) return;
    this.lastSmash = n;
    if (speed > 22 && n >= 3) {
      try {
        this.ctx.game.slowMo(0.35, 0.9);
      } catch {
        /* slow-mo optional */
      }
      s.toWorld(hp.x, 3, 0, _v);
      this.ctx.events.emit('bigMoment', { position: _v.clone(), score: 0.6 + Math.min(0.3, n * 0.03), kind: 'showroom', radius: 18 });
      // the neon sign shakes loose on a big smash
      if (n >= 5) s.signHit(SHOWROOM.signDp + 1, v);
    }
  }

  // ───────────────────────────── paint booth ─────────────────────────────
  paint(s: Showroom | null): string {
    const ctx = this.ctx;
    const veh = ctx.vehicle;
    if (!veh.active || !veh.build) return 'error: no car to paint';
    const pick = () => PALETTE[Math.floor(Math.random() * PALETTE.length)];
    const body = pick();
    let roof = pick();
    for (let i = 0; i < 6 && roof === body; i++) roof = pick();
    const b = cloneBuild(veh.build);
    b.paint.color = body;
    b.paint.twoTone = true;
    b.paint.roofColor = roof;
    b.wheels.rimColor = roof;
    const fins = ['gloss', 'metallic', 'pearl', 'matte'] as const;
    b.paint.finish = fins[Math.floor(Math.random() * fins.length)];
    let fin: string = b.paint.finish;
    try {
      veh.applyBuild(b);
      // S04-b: a generated car (fleet def) has one more finish the hero paint can't do: 1 in 5 comes out chrome
      const gv = veh.visual as { setFinish?(f: string): void } | null;
      if (gv?.setFinish && Math.random() < 0.2) {
        gv.setFinish('chrome');
        fin = 'chrome';
      }
    } catch {
      return 'error: paint failed';
    }
    this.paints++;
    // coloured mist ×3 + confetti
    const p = veh.state.position;
    const fx = ctx.fx;
    try {
      for (let i = 0; i < 3; i++) {
        _v.set(p.x + (Math.random() - 0.5) * 3, p.y + 0.8 + i * 0.6, p.z + (Math.random() - 0.5) * 3);
        fx.dust(_v, 2.4, i === 1 ? roof : body);
      }
      _v.set(p.x, p.y + 2.5, p.z);
      fx.debrisBurst?.({ position: _v, velocity: _v2.set(0, 5, 0), count: 60, size: 0.09, kind: 'paper' });
      fx.mist?.(_v, _v2.set(0, 1.5, 0), 3);
    } catch {
      /* fx */
    }
    try {
      ctx.audio.ui('confirm');
    } catch {
      /* audio */
    }
    ctx.events.emit('toast', { text: `🎨 Fresh paint: ${colorName(body)} + ${colorName(roof)}, ${fin}`, ms: 1800 });
    ctx.events.emit('showrooms.paint', { site: s?.id ?? 0, color: body, roof });
    return `painted ${body} (${fin}) with a ${roof} roof and rims`;
  }

  // ───────────────────────────── garage ─────────────────────────────
  interact(): boolean {
    const s = this.candidate;
    if (!s) return false;
    this.open(s);
    return true;
  }

  open(s: Showroom | null): string {
    const ctx = this.ctx;
    const g = ctx.garage as { openShowroom?(o: { name: string; site: number }): void };
    if (!g.openShowroom) return 'error: garage has no showroom tab';
    this.openSite = s;
    ctx.events.emit('showrooms.open', { site: s?.id ?? 0 });
    g.openShowroom({ name: s?.name ?? 'Showroom', site: s?.id ?? 0 });
    return `showroom open${s ? `: ${s.name}` : ''}`;
  }

  /** Garage → world: the hero build or a fleet def, rolling out of the service door at exitKmh. */
  driveOut(o: { build?: CarBuild; defId?: string; color?: string; scale?: number; finish?: string; mounts?: string | null }): void {
    const ctx = this.ctx;
    const s = this.openSite;
    this.openSite = null;
    const pose = s ? s.exitPose() : ctx.world.data.spawn;
    const build = o.build ?? ctx.save.data.garage.current;
    if (o.build) ctx.save.update((d) => (d.garage.current = cloneBuild(o.build!)));
    ctx.vehicle.despawn();
    ctx.vehicle.spawn(cloneBuild(build), pose);
    ctx.game.play();
    const v = s ? SHOWROOM.exitKmh / 3.6 : 0;
    if (o.defId) {
      setNextBecome(o.scale ?? 1, o.color ?? '', o.finish === 'stock' ? '' : o.finish ?? '');
      const c = ctx.control as { becomeNow?(id: string): string };
      const r = c.becomeNow ? c.becomeNow(`fleet.${o.defId}`) : (void ctx.control.become(`fleet.${o.defId}`), '');
      if (r.startsWith('error')) ctx.events.emit('toast', { text: r, ms: 2400 });
      else {
        // the hand-off read the car's last state: put the new vehicle at the door, rolling out
        _h.position.set(pose.position.x, pose.position.y, pose.position.z);
        _h.velocity.set(Math.sin(pose.yaw) * v, 0, Math.cos(pose.yaw) * v);
        _h.yaw = pose.yaw;
        _h.pitch = 0;
        _h.agl = 0;
        _h.grounded = true;
        ctx.control.place(_h);
      }
    } else {
      // roll out of the door
      const b = ctx.vehicle.chassis;
      if (b && v > 0) b.setLinvel({ x: Math.sin(pose.yaw) * v, y: 0, z: Math.cos(pose.yaw) * v }, true);
    }
    // V08 hardware picked on the Showroom tab ('none' = strip it, null = keep the saved loadout): bolted on once
    // the mounts system has measured the new vehicle (its update runs after ours)
    this.pendingMounts = o.mounts ?? null;
    this.mountsWait = 2;
  }

  private boltMounts(): void {
    const m = this.ctx.features.mounts;
    const want = this.pendingMounts;
    this.pendingMounts = null;
    if (!m || !want) return;
    try {
      if (want === 'none') m.clear();
      else m.preset(want as Parameters<typeof m.preset>[0]);
    } catch {
      /* mounts optional */
    }
  }

  // ───────────────────────────── restore ─────────────────────────────
  restore(near?: THREE.Vector3, radius?: number): void {
    for (const s of this.list) {
      if (near && radius !== undefined && s.position.distanceTo(near) > radius + 40) continue;
      s.restore();
    }
  }

  dispose(): void {
    for (const off of this.offs) off();
    this.offs.length = 0;
    this.ctx.tasks.cancel('showrooms.towns');
    this.towns.clear();
    for (const s of this.list) {
      s.dispose();
      leakWatch.released(s);
    }
    this.list.length = 0;
    if (this.shared) disposeShared(this.shared);
    this.shared = null;
    if (this.ctx.showrooms === this) this.ctx.showrooms = undefined;
    this.ctx.carInteract = undefined;
  }

  command(line: string): string {
    return showroomCommand(this, this.ctx, line);
  }

  /** gca.json().features.showrooms */
  stateJson(): unknown {
    const s = this.hot;
    return {
      sites: this.list.length,
      nearest: s ? { id: s.id, name: s.name, broken: s.broken, panes: s.panes, displaced: s.displaced } : null,
      candidate: this.candidate?.name ?? null,
      paints: this.paints,
    };
  }
}
