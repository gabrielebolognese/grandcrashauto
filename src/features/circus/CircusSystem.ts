import * as THREE from 'three';
import type { CameraOverride, CameraOverridePose, GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import type { Handoff, Playable } from '../../game/registry';
import type { Weapons } from '../weapons/Weapons';
import type { CharacterHandle } from '../characters/types';
import { CONFIG } from '../../config';
import { ACTS, type ActId } from './Acts';
import { CircusAssets } from './assets';
import { CIRCUS } from './config';
import { Globe } from './Globe';
import { L } from './layout';
import { Site, type SiteAnchor } from './Site';

const DEG = Math.PI / 180;
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _d = new THREE.Vector3();
const _p = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _up = new THREE.Vector3(0, 1, 0);
const LOT_SAMPLES = [
  [-1, -1], [0, -1], [1, -1], [-1, 0], [1, 0], [-1, 1], [0, 1], [1, 1], [-0.5, 0], [0.5, 0], [0, -0.5], [0, 0.5],
] as const;
const _riderOff = new THREE.Matrix4().makeTranslation(0, 0.42, -0.18);
const _h: Handoff = { position: new THREE.Vector3(), velocity: new THREE.Vector3(), yaw: 0, pitch: 0, agl: 0, grounded: true };

type OpKind = 'cannon' | 'globe';
interface Op {
  kind: OpKind;
  site: Site;
  /** 'car' = your car is in the breech. */
  ammo: 'me' | 'car';
  prevId: string;
  charging: boolean;
  /** Set while firing: handoff() returns the muzzle + launch velocity. */
  launch: boolean;
  lp: THREE.Vector3;
  lv: THREE.Vector3;
  upWas: boolean;
  rider: CharacterHandle | null;
}

interface Shot {
  site: Site;
  kind: 'car' | 'rag' | 'other';
  t: number;
  rips: number;
}

/**
 * T8-N03 · the circus feature system: the sites (the city meadow + "circus here" ones, ABSOLUTE anchors, streamed in
 * within 2.5 km / out beyond 3.2 km), the show clock (game time, never restarts: per-site offsets), the CIRCUS mode
 * playable (in the cannon: aim / power / FIRE / exit; on the 4th bike inside the Globe of Speed), loose spawned Globes,
 * and the command surface. Everything a site does lives in Site.ts.
 */
export class CircusSystem implements FeatureSystem {
  readonly name = 'circus';
  readonly sites = new Map<string, Site>();
  readonly anchors: SiteAnchor[] = [];
  assets: CircusAssets | null = null;
  private clock = 0;
  private offsets = new Map<string, number>();
  private cityReady = false;
  private scanning = false;
  op: Op | null = null;
  private shot: Shot | null = null;
  readonly playable: Playable;
  private cam: CameraOverride;
  private camPos = new THREE.Vector3();
  private camLook = new THREE.Vector3();
  private camInit = false;
  private lastOther = 'car';
  private looseGlobes: Globe[] = [];
  private spawnN = 0;
  private townsSeen = new Set<string>();
  private townT = 2;
  private offs: (() => void)[] = [];
  private readonly focus = new THREE.Vector3();

  constructor(readonly ctx: GameContext) {
    const self = this;
    this.playable = {
      id: 'circus.cannon',
      mode: 'circus',
      enter: (h) => this.enter(h),
      exit: () => this.exitOp(),
      place: () => {},
      handoff: (out) => this.handoffOut(out),
      get focus() {
        return self.op ? self.opFocus(self.focus) : null;
      },
      interact: () => this.leave(),
      explode: () => this.blowUp(),
      reset: () => void this.leave(),
    };
    this.cam = {
      owner: 'circus.cam', blendIn: 0.6, blendOut: 0.5, shake: true, cancellable: false,
      pose: (dt, out) => this.camPose(dt, out),
      onEnd: () => {
        this.camInit = false;
      },
    };
    this.registerInput();
  }

  private registerInput(): void {
    const ctx = this.ctx;
    try {
      ctx.ui.addButton({ id: 'circus.exit', slot: 'r2', label: 'EXIT', icon: '🚪', modes: ['circus'], onPress: () => void this.leave() });
      ctx.ui.addButton({
        id: 'circus.power', slot: 'r1', label: 'POWDER', icon: '🧨', modes: ['circus'], onHold: (down) => (this.powerHeld = down),
        visible: () => this.op?.kind === 'cannon', progress: () => (this.op?.kind === 'cannon' ? this.op.site.cannon.power : -1),
      });
      ctx.ui.addButton({
        id: 'circus.cannon', slot: 'context', label: 'CANNON', icon: '🎪', modes: ['foot', 'hero'], priority: 6, onPress: () => void this.boardFrom(ctx.game.mode === 'hero' ? 'hero' : 'foot'),
        visible: () => !!this.cannonNear(),
      });
      ctx.ui.addButton({
        id: 'circus.globe', slot: 'context', label: 'GLOBE', icon: '🌐', modes: ['foot', 'hero'], priority: 6, onPress: () => void this.boardFrom(ctx.game.mode === 'hero' ? 'hero' : 'foot'),
        visible: () => !this.cannonNear() && !!this.globeNear(),
      });
      ctx.ui.addButton({
        id: 'circus.load', slot: 'context', label: 'LOAD', icon: '🎪', modes: ['car'], priority: 6, onPress: () => void this.boardFrom('car'),
        visible: () => !!this.rampNear(),
      });
    } catch {
      /* HUD */
    }
  }

  private powerHeld = false;

  init(): void {
    const ctx = this.ctx;
    this.assets = new CircusAssets(ctx);
    const prev = ctx.carInteract;
    ctx.carInteract = () => this.boardFrom('car') || (prev ? prev() : false);
    ctx.ui.setModeCard?.('circus', () => {
      const op = this.op;
      if (!op) return null;
      if (op.kind === 'globe') return { big: `${Math.round(op.site.globe.state === 'loose' ? op.site.globe.speed * 3.6 : CIRCUS.globe.bikeSpeed * 3.6)}`, unit: 'KM/H', line: op.site.globe.state === 'loose' ? 'the ball is loose: lean to steer it' : 'wall of death' };
      const c = op.site.cannon;
      return { big: `${Math.round(40 + 60 * c.power)}`, unit: '% POWDER', line: `elev ${Math.round(c.elev / DEG)}° · ${Math.round(c.speed)} m/s${op.ammo === 'car' ? ' · CAR' : ''}`, meter: c.power };
    });
    this.offs.push(
      ctx.events.on('controlChanged', (e) => {
        if (e.id !== 'circus.cannon') this.lastOther = e.id;
      }),
      ctx.events.on('physicsBudget.cleanup', () => {
        for (const g of this.looseGlobes) g.remove();
        this.looseGlobes.length = 0;
      }),
    );
    const off = ctx.damage?.onRestore?.((o) => {
      for (const s of [...this.sites.values()]) {
        if (o?.near && s.center.distanceTo(o.near) > (o.radius ?? 0) + 200) continue;
        this.unload(s.anchor.id);
      }
    });
    if (off) this.offs.push(off);
  }

  // ─────────────────────────────── sites ───────────────────────────────
  /** The city meadow lot: first flat 140 m square east of the city (64 m grid scan, sliced). */
  private scanCity(): void {
    if (this.scanning || this.cityReady) return;
    const ctx = this.ctx;
    const T = ctx.terrain;
    if (!T) return;
    this.scanning = true;
    const S = CIRCUS.scan;
    const cb = CONFIG.world.cityBounds;
    const xs: number[] = [];
    for (let x = cb.maxX + S.fromX; x <= cb.maxX + S.toX; x += S.step) xs.push(x);
    const zs: number[] = [0];
    for (let z = S.step; z <= Math.max(-S.zMin, S.zMax); z += S.step) {
      if (z <= S.zMax) zs.push(z);
      if (-z >= S.zMin) zs.push(-z);
    }
    let ix = 0, iz = 0;
    let found: { x: number; z: number; y: number } | null = null;
    const test = (ax: number, az: number) => this.flatLot(ax, az);
    ctx.tasks.enqueue('circus', () => {
      for (let n = 0; n < 12 && !found; n++) {
        if (ix >= xs.length) break;
        const ax = xs[ix], az = zs[iz];
        let y: number | null = null;
        try {
          y = test(ax, az);
        } catch {
          y = null;
        }
        if (y !== null) found = { x: ax, z: az, y };
        if (++iz >= zs.length) {
          iz = 0;
          ix++;
        }
      }
      if (!found && ix < xs.length) return false;
      const ax = found ? found.x : cb.maxX + 320, az = found ? found.z : 0;
      let ay = found ? found.y : 0;
      try {
        const o = ctx.origin.offset;
        ay = ctx.world.groundHeightAt(ax - o.x, az - o.z);
      } catch {
        /* keep */
      }
      this.anchors.unshift({ id: 'city', name: 'Big Top (city meadow)', ax, ay, az, yaw: Math.atan2(-ax, -az), seed: 7331, city: true, spawned: false });
      this.cityReady = true;
      this.scanning = false;
      return true;
    });
  }

  /** Ground height at ABSOLUTE (ax, az) when a 140 m lot there is flat (< maxSlope), dry and off the highways; else null. */
  private flatLot(ax: number, az: number): number | null {
    const ctx = this.ctx;
    const T = ctx.terrain;
    if (!T) return null;
    const S = CIRCUS.scan;
    const tan = Math.tan(S.maxSlope * DEG);
    const o = ctx.origin.offset;
    const hAt = (x: number, z: number) => T.heightAt(x - o.x, z - o.z);
    const c = hAt(ax, az);
    if (!Number.isFinite(c)) return null;
    const H = S.half;
    for (const [dx, dz] of LOT_SAMPLES) {
      const h = hAt(ax + dx * H, az + dz * H);
      const d = Math.sqrt(dx * dx + dz * dz) * H;
      if (!Number.isFinite(h) || Math.abs(h - c) / d > tan) return null;
      try {
        if (ctx.world.isDeepWater(ax + dx * H - o.x, az + dz * H - o.z)) return null;
        if (ctx.highways?.isOnHighway(ax + dx * H - o.x, az + dz * H - o.z)) return null;
      } catch {
        /* world */
      }
    }
    return c;
  }

  /** S05 towns: a fairground circus beside every town (not villages) whose outskirts offer a flat lot. */
  private scanTowns(): void {
    const T = this.ctx.features.towns;
    if (!T) return;
    let known: { site: { key: string; name: string; size: string; ax: number; az: number; len: number; seed: number }; dist: number }[];
    try {
      known = T.known(8);
    } catch {
      return;
    }
    for (const k of known) {
      const t = k.site;
      if (t.size !== 'town' || this.townsSeen.has(t.key)) continue;
      this.townsSeen.add(t.key);
      if (this.anchors.filter((a) => a.id.startsWith('town-')).length >= 16) return;
      const r = t.len / 2 + 170;
      for (let i = 0; i < 8; i++) {
        const a = ((t.seed % 8) + i) * (Math.PI / 4);
        const ax = t.ax + Math.sin(a) * r, az = t.az + Math.cos(a) * r;
        let y: number | null = null;
        try {
          y = this.flatLot(ax, az);
        } catch {
          y = null;
        }
        if (y === null) continue;
        this.anchors.push({ id: `town-${t.key}`, name: `Big Top (${t.name})`, ax, ay: y, az, yaw: Math.atan2(t.ax - ax, t.az - az), seed: (t.seed % 9000) + 100, city: false, spawned: false });
        break;
      }
    }
  }

  private load(a: SiteAnchor): Site | null {
    if (!this.assets) return null;
    let s = this.sites.get(a.id);
    if (s) return s;
    try {
      s = new Site(this.ctx, a, this.assets);
    } catch (err) {
      console.error('[circus] site build failed', err);
      return null;
    }
    this.sites.set(a.id, s);
    return s;
  }

  private unload(id: string): void {
    const s = this.sites.get(id);
    if (!s) return;
    if (this.op?.site === s) this.leave();
    if (this.shot?.site === s) this.shot = null;
    s.dispose();
    this.sites.delete(id);
  }

  /** Pitch a circus at a LOCAL point (yaw: entrance direction). */
  pitchAt(p: THREE.Vector3, yaw: number): string {
    const o = this.ctx.origin.offset;
    if (this.anchors.filter((a) => a.spawned).length >= 3) {
      const old = this.anchors.find((a) => a.spawned)!;
      this.unload(old.id);
      this.anchors.splice(this.anchors.indexOf(old), 1);
    }
    let gy = p.y;
    try {
      gy = this.ctx.world.groundHeightAt(p.x, p.z);
    } catch {
      /* keep */
    }
    const n = ++this.spawnN;
    const a: SiteAnchor = { id: `here${n}`, name: `Big Top #${n}`, ax: p.x + o.x, ay: gy, az: p.z + o.z, yaw, seed: 9000 + n * 17, city: false, spawned: true };
    this.anchors.push(a);
    let steep = 0;
    try {
      steep = this.ctx.terrain?.steepNear?.(p.x, p.z, 60) ?? 0;
    } catch {
      /* terrain */
    }
    this.load(a);
    return `🎪 circus pitched here${steep > 8 ? ` (the ground is steep here: ${Math.round(steep)}°, it may float)` : ''}`;
  }

  clear(): string {
    let n = 0;
    for (const a of [...this.anchors]) {
      this.unload(a.id);
      if (a.spawned) {
        this.anchors.splice(this.anchors.indexOf(a), 1);
        n++;
      }
    }
    for (const g of this.looseGlobes) g.dispose();
    this.looseGlobes.length = 0;
    return `🎪 circus cleared (${n} pitched removed, the city one rebuilds)`;
  }

  /** The nearest live site to the focus. */
  nearest(): Site | null {
    let best: Site | null = null;
    for (const s of this.sites.values()) if (!best || s.dist < best.dist) best = s;
    return best;
  }

  /** Make sure the city circus is there (teleports, commands). */
  ensureCity(): Site | null {
    const a = this.anchors.find((x) => x.city);
    return a ? this.load(a) : null;
  }

  cityAbs(): { x: number; z: number; y: number; yaw: number } | null {
    const a = this.anchors.find((x) => x.city);
    return a ? { x: a.ax, z: a.az, y: a.ay, yaw: a.yaw } : null;
  }

  // ─────────────────────────────── show clock ───────────────────────────────
  showTime(a: SiteAnchor): number {
    const off = this.offsets.get(a.id) ?? (a.seed % 120);
    const t = (this.clock + off) % CIRCUS.showLength;
    return t < 0 ? t + CIRCUS.showLength : t;
  }

  /** Jump a site's show to an act. */
  startAct(s: Site, id: ActId): void {
    const a = ACTS.find((x) => x.id === id);
    if (!a) return;
    this.offsets.set(s.anchor.id, (((a.t0 + 0.01 - this.clock) % CIRCUS.showLength) + CIRCUS.showLength) % CIRCUS.showLength);
  }

  // ─────────────────────────────── boarding ───────────────────────────────
  private me(out: THREE.Vector3): THREE.Vector3 | null {
    const ctx = this.ctx;
    try {
      return ctx.control.active.handoff(_h).position ? out.copy(_h.position) : null;
    } catch {
      return null;
    }
  }

  private cannonNear(): Site | null {
    if (!this.me(_p)) return null;
    for (const s of this.sites.values()) {
      if (s.dist > 150 || s.cannon.dead) continue;
      s.cannon.breech(_v);
      const dx = _p.x - _v.x, dz = _p.z - _v.z;
      if (dx * dx + dz * dz < (CIRCUS.cannon.reach + 2) ** 2 && Math.abs(_p.y - _v.y) < 6) return s;
    }
    return null;
  }

  private rampNear(): Site | null {
    const v = this.ctx.vehicle;
    if (!v.active || this.ctx.game.mode !== 'car') return null;
    const p = v.state.position;
    for (const s of this.sites.values()) {
      if (s.dist > 150 || s.cannon.dead) continue;
      s.toWorld((L.ramp.x0 + L.ramp.x1) / 2, 1, L.cannon.z, _v);
      const dx = p.x - _v.x, dz = p.z - _v.z;
      if (dx * dx + dz * dz < 9 * 9 && v.state.velocity.length() < CIRCUS.cannon.loadSpeed) return s;
    }
    return null;
  }

  private globeNear(): Site | null {
    if (!this.me(_p)) return null;
    for (const s of this.sites.values()) {
      if (s.dist > 150 || (s.globe.state !== 'stand' && s.globe.state !== 'loose')) continue;
      const g = s.globe.group.position;
      const dx = _p.x - g.x, dz = _p.z - g.z;
      if (dx * dx + dz * dz < 8 * 8) return s;
    }
    return null;
  }

  /** F next to the cannon / the Globe / on the ramp (car). True = handled. */
  boardFrom(kind: 'car' | 'foot' | 'hero'): boolean {
    if (this.op) return false;
    if (kind === 'car') {
      const s = this.rampNear();
      if (!s) return false;
      return this.board(s, 'cannon', 'car') === 'ok';
    }
    const c = this.cannonNear();
    if (c) return this.board(c, 'cannon', 'me') === 'ok';
    const g = this.globeNear();
    if (g) return this.board(g, 'globe', 'me') === 'ok';
    return false;
  }

  /** Get in: becomes the CIRCUS playable (prev parked / hidden by Become). */
  board(s: Site, kind: OpKind, ammo: 'me' | 'car'): string {
    const ctx = this.ctx;
    if (this.op) return 'error: already in';
    const prevId = ctx.control.active.id === 'circus.cannon' ? this.lastOther : ctx.control.active.id;
    this.op = { kind, site: s, ammo, prevId, charging: false, launch: false, lp: new THREE.Vector3(), lv: new THREE.Vector3(), upWas: true, rider: null };
    const C = ctx.control as unknown as { becomeNow?(id: string): string };
    const r = C.becomeNow ? C.becomeNow('circus.cannon') : 'error: no control';
    if (r.startsWith('error')) {
      this.op = null;
      return r;
    }
    return 'ok';
  }

  private enter(_h0: Handoff): void {
    const ctx = this.ctx;
    if (!this.op) {
      // Become ▸ Human cannonball from anywhere: the nearest circus (the city one if none is near)
      let s = this.nearest();
      if (!s || s.dist > 3000) s = this.ensureCity();
      if (!s) throw new Error('no circus to climb into');
      this.op = { kind: 'cannon', site: s, ammo: 'me', prevId: this.lastOther === 'circus.cannon' ? 'foot' : this.lastOther, charging: false, launch: false, lp: new THREE.Vector3(), lv: new THREE.Vector3(), upWas: true, rider: null };
    }
    const op = this.op;
    if (op.prevId === 'car' && op.ammo !== 'car') op.prevId = 'foot';
    op.site.operated = true;
    if (op.kind === 'cannon') {
      op.site.cannon.showArc = true;
      op.site.cannon.tYaw = op.site.cannon.yaw;
      op.site.cannon.tElev = op.site.cannon.elev;
      (ctx.weapons as Weapons | undefined)?.lend?.({ owner: 'circus', fire: 'FIRE', alt: 'EXIT', weapon: 'CANNON', weaponIcon: '🎪' });
      ctx.audio.cineCircus?.drumRoll(op.site.cannon.breech(_v), 1.2);
      ctx.events.emit('toast', { text: op.ammo === 'car' ? '🎪 Car loaded! Aim (WASD / mouse), hold Shift for powder, Space / click FIRE' : '🎪 In the cannon! Aim (WASD / mouse), hold Shift for powder, Space / click FIRE · F climbs out', ms: 3200 });
    } else {
      const g = op.site.globe;
      g.playerRides = true;
      if (g.state === 'stand') g.looping = true;
      const C = ctx.characters;
      if (C) {
        op.rider = C.create({ look: C.defaultLook?.('player') ?? undefined, seed: 4242, shadow: true, rubberneck: false, clip: 'sitPilot' });
      }
      ctx.events.emit('toast', { text: '🌐 On the wall of death! A / D lean the loop · F hops off', ms: 2600 });
    }
    this.camInit = false;
    ctx.cameraRig.setOverride?.(this.cam);
  }

  /** Become away (any reason): drop the op, put the car back on the ramp if it waited in the breech. */
  private exitOp(): Handoff {
    const out = this.handoffOut({ position: new THREE.Vector3(), velocity: new THREE.Vector3(), yaw: 0, pitch: 0, agl: 0, grounded: true });
    this.dropOp();
    return out;
  }

  private dropOp(): void {
    const ctx = this.ctx;
    const op = this.op;
    if (!op) return;
    this.op = null;
    op.site.operated = false;
    op.site.cannon.showArc = false;
    if (op.kind === 'globe') {
      op.site.globe.playerRides = false;
      op.site.globe.steer = 0;
      op.rider?.dispose();
    }
    (ctx.weapons as Weapons | undefined)?.lend?.(null, 'circus');
    if (ctx.cameraRig.override === this.cam) ctx.cameraRig.setOverride?.(null);
    if (op.ammo === 'car') {
      try {
        ctx.vehicle.chassis?.setGravityScale(1, true);
      } catch {
        /* car */
      }
    }
  }

  private handoffOut(out: Handoff): Handoff {
    const op = this.op;
    if (op?.launch) {
      out.position.copy(op.lp);
      out.velocity.copy(op.lv);
      out.yaw = Math.atan2(op.lv.x, op.lv.z);
      out.pitch = Math.asin(Math.max(-1, Math.min(1, op.lv.y / Math.max(1, op.lv.length()))));
      out.agl = 4;
      out.grounded = false;
      return out;
    }
    if (op) {
      // beside the wagon / the Globe's gate, on the ground
      const s = op.site;
      if (op.kind === 'cannon') s.toWorld(L.cannon.x, 0, L.cannon.z + 3.2, out.position);
      if (op.kind === 'globe') out.position.copy(s.globe.group.position).addScaledVector(_d.set(0, 0, -1).applyQuaternion(s.root.quaternion), s.globe.R + 2);
      try {
        out.position.y = this.ctx.world.groundHeightAt(out.position.x, out.position.z);
      } catch {
        /* keep */
      }
      out.velocity.set(0, 0, 0);
      out.yaw = s.anchor.yaw;
      out.pitch = 0;
      out.agl = 0;
      out.grounded = true;
      return out;
    }
    out.position.copy(this.ctx.engine.camera.position);
    out.velocity.set(0, 0, 0);
    out.grounded = true;
    out.agl = 0;
    return out;
  }

  private opFocus(out: THREE.Vector3): THREE.Vector3 {
    const op = this.op!;
    return op.kind === 'cannon' ? op.site.cannon.breech(out) : out.copy(op.site.globe.group.position);
  }

  /** F / EXIT: back to what you were, beside the cannon / Globe. */
  leave(): boolean {
    const op = this.op;
    if (!op) return false;
    const ctx = this.ctx;
    const C = ctx.control as unknown as { becomeNow?(id: string): string };
    if (op.kind === 'globe' && op.site.globe.state === 'loose') {
      // hop off a rolling ball: you're thrown out
      return this.launchMe(op, op.site.globe.group.position, _v.set((Math.random() - 0.5) * 8, 7, (Math.random() - 0.5) * 8));
    }
    const back = op.ammo === 'car' ? 'car' : op.prevId;
    if (op.ammo === 'car') {
      const s = op.site;
      s.toWorld((L.ramp.x0 + L.ramp.x1) / 2 + 3, 0.5, L.cannon.z, _v);
      op.launch = true;
      op.lp.copy(_v);
      op.lv.set(0, 0, 0);
    }
    C.becomeNow?.(back);
    if (ctx.control.active.id === 'circus.cannon') this.dropOp();
    return true;
  }

  /** X in the cannon: the cannon blows up with you in it. */
  private blowUp(): void {
    const op = this.op;
    if (!op || op.kind !== 'cannon') return;
    const s = op.site;
    s.cannon.breech(_p);
    this.ctx.fx.blast?.({ position: _p, tier: 'medium', radius: 9, sourceRef: s });
    s.cannon.dead = true;
    this.launchMe(op, _p, _v.set((Math.random() - 0.5) * 10, 22, (Math.random() - 0.5) * 10));
  }

  /** Fly out of the op as yourself (foot → ragdoll, hero, the car) from p with velocity v. */
  private launchMe(op: Op, p: THREE.Vector3, v: THREE.Vector3): boolean {
    const ctx = this.ctx;
    const C = ctx.control as unknown as { becomeNow?(id: string): string };
    op.launch = true;
    op.lp.copy(p);
    op.lv.copy(v);
    const site = op.site;
    const ammo = op.ammo;
    const back = ammo === 'car' ? 'car' : op.prevId === 'hero' ? 'hero' : op.prevId === 'car' ? 'foot' : op.prevId;
    const r = C.becomeNow ? C.becomeNow(back) : 'error';
    if (ctx.control.active.id === 'circus.cannon') this.dropOp();
    if (r.startsWith('error')) return false;
    if (ammo === 'car') {
      const ch = ctx.vehicle.chassis;
      if (ch) {
        ch.setGravityScale(1, true);
        ch.setTranslation({ x: p.x, y: p.y, z: p.z }, true);
        _d.copy(v).normalize();
        _q.setFromUnitVectors(_w.set(0, 0, 1), _d);
        ch.setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }, true);
        ch.setLinvel({ x: v.x, y: v.y, z: v.z }, true);
        _w.set(1, 0, 0).applyQuaternion(_q).multiplyScalar(1.4);
        ch.setAngvel({ x: _w.x, y: _w.y, z: _w.z }, true);
        ch.enableCcd(true);
      }
      this.shot = { site, kind: 'car', t: 0, rips: 0 };
    } else if (back === 'foot') {
      const W = ctx.walker as unknown as { throwRagdoll?(vx: number, vy: number, vz: number, src: string): boolean; ragId?: number };
      if (ctx.ragdolls && W.throwRagdoll?.(v.x, v.y, v.z, 'other')) {
        site.track(W.ragId ?? -1, true);
        this.shot = { site, kind: 'rag', t: 0, rips: 0 };
      } else this.shot = { site, kind: 'other', t: 0, rips: 0 };
    } else this.shot = { site, kind: 'other', t: 0, rips: 0 };
    return true;
  }

  fireOp(): void {
    const op = this.op;
    if (!op || op.kind !== 'cannon') return;
    const c = op.site.cannon;
    if (c.dead) {
      this.ctx.events.emit('toast', { text: '💥 The cannon is wrecked', ms: 1500 });
      return;
    }
    c.fire(_p, _v);
    try {
      this.ctx.game.slowMo(0.55, 0.6);
    } catch {
      /* slow-mo */
    }
    this.launchMe(op, _p, _v);
  }

  // ─────────────────────────────── per frame ───────────────────────────────
  update(dt: number): void {
    const ctx = this.ctx;
    if (!this.assets || !CIRCUS.enabled) return;
    this.clock += dt;
    if (!this.cityReady) this.scanCity();
    if ((this.townT -= dt) <= 0) {
      this.townT = 5;
      this.scanTowns();
    }
    // focus: what you control
    const f = this.me(this.focus) ?? this.focus.copy(ctx.engine.camera.position);
    const o = ctx.origin.offset;
    for (const a of this.anchors) {
      const dx = a.ax - o.x - f.x, dz = a.az - o.z - f.z;
      const d = Math.sqrt(dx * dx + dz * dz);
      const live = this.sites.get(a.id);
      if (!live && d < CIRCUS.streamIn) this.load(a);
      else if (live && d > CIRCUS.streamOut && this.op?.site !== live) this.unload(a.id);
    }
    const realDt = ctx.engine.realDt;
    for (const s of this.sites.values()) s.update(dt, realDt, this.showTime(s.anchor), f);
    for (let i = this.looseGlobes.length - 1; i >= 0; i--) {
      const g = this.looseGlobes[i];
      g.update(dt, true);
      ctx.audio.cineCircus?.globe(`loose${i}`, g.looping ? g.group.position : null, g.speed);
      if (g.state === 'gone') {
        for (const r of g.riders) r?.dispose();
        g.dispose();
        this.looseGlobes.splice(i, 1);
      }
    }
    if (this.op) this.opUpdate(dt, realDt);
    if (this.shot) this.shotUpdate(dt);
  }

  fixedUpdate(dt: number): void {
    for (const s of this.sites.values()) s.fixedUpdate(dt);
    for (const g of this.looseGlobes) g.fixedUpdate(dt);
    // a loaded car waits in the breech
    const op = this.op;
    if (op && op.ammo === 'car' && !op.launch) {
      const ch = this.ctx.vehicle.chassis;
      if (ch) {
        const c = op.site.cannon;
        c.muzzle(_p, _d);
        c.breech(_v);
        _v.lerp(_p, 0.25);
        ch.setGravityScale(0, true);
        ch.setTranslation({ x: _v.x, y: _v.y, z: _v.z }, true);
        _q.setFromUnitVectors(_w.set(0, 0, 1), _d);
        ch.setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }, true);
        ch.setLinvel({ x: 0, y: 0, z: 0 }, true);
        ch.setAngvel({ x: 0, y: 0, z: 0 }, true);
      }
    }
  }

  private opUpdate(dt: number, realDt: number): void {
    const ctx = this.ctx;
    const op = this.op!;
    const st = ctx.input.state;
    if (op.kind === 'cannon') {
      const c = op.site.cannon;
      const C = CIRCUS.cannon;
      // aim: stick / WASD + mouse / drag
      c.tYaw -= (st.moveX * C.yawRate * DEG * realDt) + st.lookX * C.mouseK * DEG;
      c.tElev += (st.moveY * C.elevRate * DEG * realDt) - st.lookY * C.mouseK * DEG;
      c.tElev = Math.max(C.elevMin * DEG, Math.min(C.elevMax * DEG, c.tElev));
      c.yaw = c.tYaw;
      c.elev = c.tElev;
      // powder: Shift / BOOST / POWDER held, or FIRE held (release fires)
      const fireHeld = ctx.input.held('weapon.fire');
      if (st.boost || this.powerHeld || fireHeld) c.power = Math.min(1, c.power + C.powerRate * realDt);
      if (fireHeld) op.charging = true;
      if (ctx.input.released('weapon.fire') || (op.charging && !fireHeld)) {
        op.charging = false;
        this.fireOp();
        return;
      }
      ctx.input.pressed('weapon.fire');
      if (ctx.input.pressed('weapon.alt')) {
        this.leave();
        return;
      }
      const up = st.up > 0.5;
      if (up && !op.upWas) {
        op.upWas = true;
        this.fireOp();
        return;
      }
      op.upWas = up;
    } else {
      const g = op.site.globe;
      g.steer = THREE.MathUtils.clamp(g.steer + (st.moveX - g.steer) * Math.min(1, realDt * 3), -1, 1);
      if (g.state === 'loose') {
        // lean = turn the rolling ball
        const a = Math.atan2(g.hx, g.hz) - st.moveX * 0.9 * dt;
        g.hx = Math.sin(a);
        g.hz = Math.cos(a);
      }
      const r = op.rider;
      if (r) {
        g.group.updateMatrixWorld();
        _m.multiplyMatrices(g.group.matrixWorld, g.bikeLocal[3]);
        _m.multiply(_riderOff);
        r.setMatrix(_m);
      }
      if (g.state === 'stopped' || g.state === 'gone' || g.state === 'sunk') this.leave();
    }
  }

  /** The player in flight out of the cannon: rips through the canvas, ends after 8 s. */
  private shotUpdate(dt: number): void {
    const sh = this.shot!;
    sh.t += dt;
    if (sh.t > 8 || !this.sites.has(sh.site.anchor.id)) {
      this.shot = null;
      return;
    }
    const p = this.me(_p);
    if (!p) return;
    const t = sh.site.tent;
    if (t.state !== 'up' || sh.rips > 3) return;
    sh.site.toSite(p, _w);
    if (Math.sqrt(_w.x * _w.x + _w.z * _w.z) > L.tentR + 4 || _w.y > L.topH + 3) return;
    if (t.nearestCell(p, 2.2) >= 0 && t.rip(p, 2.2)) sh.rips++;
  }

  private camPose(dt: number, out: CameraOverridePose): boolean {
    const op = this.op;
    if (!op) return false;
    if (op.kind === 'cannon') {
      const c = op.site.cannon;
      c.muzzle(_p, _d);
      c.breech(_v);
      // over the shoulder of the breech, looking down the barrel and its arc
      _w.copy(_v).addScaledVector(_d, -7.5).addScaledVector(_up, 3.2);
      this.camLook.copy(_p).addScaledVector(_d, 28);
    } else {
      const g = op.site.globe;
      g.bikeWorld(3, _v);
      // from the far wall, through the lattice, at your bike
      _w.copy(g.group.position).sub(_v).multiplyScalar(0.55).add(g.group.position);
      this.camLook.copy(_v);
    }
    const k = this.camInit ? Math.min(1, dt * 6) : 1;
    this.camInit = true;
    this.camPos.lerp(_w, k);
    out.pos.copy(this.camPos);
    _m.lookAt(this.camPos, this.camLook, _up);
    out.quat.setFromRotationMatrix(_m);
    out.fov = op.kind === 'globe' ? 78 : 62;
    return true;
  }

  // ─────────────────────────────── commands / spawns ───────────────────────────────
  /** A loose Globe of Speed at a LOCAL point rolling along yaw. */
  spawnGlobe(p: THREE.Vector3, yaw: number): string {
    const A = this.assets;
    if (!A) return 'error: circus not ready';
    if (this.looseGlobes.length >= 3) {
      const g = this.looseGlobes.shift()!;
      for (const r of g.riders) r?.dispose();
      g.dispose();
    }
    const low = this.ctx.quality.isMobile || this.ctx.quality.level === 'low';
    const g = new Globe(this.ctx, A.globeGeo(low), A.steelMat, A.bikeGeo, A.glossMat);
    let gy = p.y;
    try {
      gy = this.ctx.world.groundHeightAt(p.x, p.z);
    } catch {
      /* keep */
    }
    g.placeOnStand(p.x, gy + g.R + 0.2, p.z, yaw);
    this.ctx.engine.scene.add(g.group);
    const C = this.ctx.characters;
    if (C) for (let i = 0; i < 3; i++) g.riders[i] = C.create({ seed: 5150 + this.spawnN * 7 + i, shadow: true, rubberneck: false, clip: 'sitPilot' });
    const o = this.ctx.origin.offset;
    const home = Math.sqrt((p.x + o.x) ** 2 + (p.z + o.z) ** 2) < 6000 ? new THREE.Vector3(-o.x, 0, -o.z) : null;
    g.loose(Math.sin(yaw) * 10, Math.cos(yaw) * 10, home);
    this.looseGlobes.push(g);
    return '🌐 a Globe of Speed rolls loose, bikes looping inside';
  }

  info(): Record<string, unknown> {
    const n = this.nearest();
    return {
      sites: [...this.sites.values()].map((s) => s.info()),
      anchors: this.anchors.map((a) => ({ id: a.id, name: a.name, x: Math.round(a.ax), z: Math.round(a.az) })),
      nearest: n?.anchor.id ?? null,
      show: n ? +this.showTime(n.anchor).toFixed(1) : null,
      act: n ? (ACTS.filter((a) => a.id !== 'wire').find((a) => this.showTime(n.anchor) >= a.t0 && this.showTime(n.anchor) < a.t1)?.id ?? null) : null,
      op: this.op ? { kind: this.op.kind, ammo: this.op.ammo, power: +this.op.site.cannon.power.toFixed(2) } : null,
      looseGlobes: this.looseGlobes.length,
    };
  }

  dispose(): void {
    for (const off of this.offs) off();
    this.offs.length = 0;
    this.dropOp();
    for (const id of [...this.sites.keys()]) this.unload(id);
    for (const g of this.looseGlobes) g.dispose();
    this.looseGlobes.length = 0;
    this.ctx.tasks.cancel?.('circus');
    this.assets?.dispose();
    this.assets = null;
  }
}
