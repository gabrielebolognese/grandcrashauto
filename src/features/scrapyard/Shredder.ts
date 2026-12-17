import * as THREE from 'three';
import type { PlayerVehicle } from '../../vehicle/PlayerVehicle';
import type { FleetVehicle } from '../fleet/FleetVehicle';
import type { FleetVehicleHandle } from '../fleet/types';
import { YARD } from './config';
import type { Site } from './Site';
import { alarmSound, crunchSound, Grind } from './sound';
import type { YardSystem } from './YardSystem';

interface Eat {
  fleet: FleetVehicle | null;
  /** A slab from the stacks (pool slot) instead of a car. */
  slab: number;
  tons: number;
  depth: number;
  sink: number;
  fire: boolean;
  fired: boolean;
  p: THREE.Vector3;
  q: THREE.Quaternion;
  color: number;
}

interface Feed {
  def: string;
  t: number;
}

interface SState {
  on: boolean;
  angle: number;
  speed: number;
  eats: Eat[];
  jam: 'none' | 'stall' | 'overload';
  jamT: number;
  broken: boolean;
  playerT: number;
  scanT: number;
  tickT: number;
  debrisT: number;
  alarmT: number;
  feed: Feed[];
  grind: Grind;
}

const _p = new THREE.Vector3();
const _p2 = new THREE.Vector3();
const _v = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler();
const _half = new THREE.Vector3();
const _uv = { x: 0, y: 0 };
const _n = new THREE.Vector3(0, 1, 0);
const _m = new THREE.Matrix4();
const _s = new THREE.Vector3(1, 1, 1);
const _rv = { x: 0, y: 0, z: 0 };
const _rv2 = { x: 0, y: 0, z: 0 };

/**
 * T6-N01 · The shredder: a 5 × 4 m hopper on a 6 m plinth (ramp up from the aisle), two counter-rotating rotor pairs
 * and a kill box. Anything in the box (fleet cars, toppled slabs) is pulled down at 1.2 m/s, D01 'impact' ticks every
 * 0.25 s for sparks and bits, shredded steel sprays out of the side chute (DebrisPool), fuel-carrying cars may
 * fireball out of the hopper. The player's car is shredded (split + explode) after 1.5 s; walkers are thrown out.
 * More than 30 t at once JAMS it: the rotors stall, smoke, a 2 s overload alarm, then it EXPLODES (D01 blast r 18,
 * the plinth breaks into 8 blocks). D01 restore / cleanup puts it back.
 */
export class Shredder {
  private readonly st = new Map<Site, SState>();
  private readonly near: FleetVehicleHandle[] = [];

  constructor(private sys: YardSystem) {}

  init(): void {
    /* per site */
  }

  siteBuilt(s: Site): void {
    this.st.set(s, {
      on: true, angle: 0, speed: 0, eats: [], jam: 'none', jamT: 0, broken: false, playerT: 0, scanT: 0, tickT: 0, debrisT: 0, alarmT: 0, feed: [],
      grind: new Grind(this.sys.ctx),
    });
    this.drawRotors(s, 0);
  }

  siteGone(s: Site): void {
    const c = this.st.get(s);
    if (!c) return;
    c.grind.stop();
    for (const e of c.eats) this.finish(s, c, e, true);
    c.eats.length = 0;
    this.st.delete(s);
  }

  broken(s: Site): boolean {
    return this.st.get(s)?.broken ?? false;
  }

  setAll(on: boolean): void {
    for (const c of this.st.values()) c.on = on;
  }

  nearAny(p: THREE.Vector3): Site | null {
    for (const s of this.sys.list) if (this.st.has(s) && this.nearBox(s, p)) return s;
    return null;
  }

  private nearBox(s: Site, p: THREE.Vector3): boolean {
    const L = s.layout;
    if (!L) return false;
    s.toSite(p.x, p.z, _uv);
    const du = _uv.x - L.shredBox.u, dv = _uv.y - L.shredBox.v;
    return du * du + dv * dv < 49;
  }

  /** F at the shredder's box: toggle it. */
  interact(p: THREE.Vector3): boolean {
    for (const [s, c] of this.st) {
      if (!this.nearBox(s, p)) continue;
      this.toggle(s, c);
      return true;
    }
    return false;
  }

  toggleAt(s: Site): void {
    const c = this.st.get(s);
    if (c) this.toggle(s, c);
  }

  private toggle(_s: Site, c: SState): void {
    c.on = !c.on;
    this.sys.ctx.events.emit('toast', { text: c.on ? '⚙️ SHREDDER ON — feed it' : '⚙️ shredder off' });
  }

  /** `yard feed <def> [x N]`: drop fleet vehicles into the nearest built hopper from 20 m. */
  feed(defId: string, n: number): string {
    const ctx = this.sys.ctx;
    const f = this.sys.focus;
    if (!ctx.fleet || !f) return 'error: no fleet';
    if (!ctx.fleet.def(defId)) return `error: unknown vehicle ${defId} (fleet list)`;
    let best: Site | null = null, bd = Infinity;
    for (const s of this.st.keys()) {
      const d = s.position.distanceToSquared(f);
      if (d < bd) {
        bd = d;
        best = s;
      }
    }
    if (!best) return 'error: no scrapyard loaded nearby (yard go first, then wait 2)';
    const c = this.st.get(best)!;
    for (let i = 0; i < n; i++) c.feed.push({ def: defId, t: i * 1.6 });
    return `feeding ${n} × ${defId} into ${best.name}'s shredder`;
  }

  /** `yard shred jam`: a bus and a fuel tanker at once. */
  jamNow(): string {
    const a = this.feed('bus', 1);
    if (a.startsWith('error')) return a;
    const ctx = this.sys.ctx;
    const second = ['dumptruck', 'mixer', 'firetruck', 'decker'].find((d) => !!ctx.fleet?.def(d)) ?? 'bus';
    for (const c of this.st.values()) for (const f of c.feed) f.t *= 0.3;
    this.feed(second, 1);
    for (const c of this.st.values()) {
      const last = c.feed[c.feed.length - 1];
      if (last) last.t = 0.6;
    }
    return `${a} + a ${second}: it will jam`;
  }

  // ─────────────────────────────── per frame ───────────────────────────────
  update(dt: number): void {
    const sites = this.sys.list;
    for (let si = 0; si < sites.length; si++) {
      const s = sites[si];
      const c = this.st.get(s);
      if (!c) continue;
      if (!s.layout) continue;
      const active = s.dist < 500;
      // rotor speed: off / jammed / broken → spin down
      const load = Math.min(1, this.tons(c) / YARD.jamTons);
      const want = c.on && !c.broken && c.jam === 'none' ? 1 - load * 0.55 : 0;
      c.speed += (want - c.speed) * Math.min(1, dt * (want > c.speed ? 1.5 : c.jam !== 'none' ? 6 : 1.2));
      c.angle = (c.angle + c.speed * 7 * dt) % (Math.PI * 2);
      if (active && !c.broken) this.drawRotors(s, c.angle);
      const L = s.layout;
      s.toWorld(L.shredder.u, L.shredder.top, L.shredder.v, _p);
      c.grind.set(active && !c.broken ? Math.max(c.speed, c.jam === 'overload' ? 0.8 : 0) : 0, c.jam !== 'none' ? 1 : load, _p);
      if (!active) continue;
      this.feedTick(s, c, dt);
      if (c.broken) continue;
      c.scanT -= dt;
      if (c.scanT <= 0) {
        c.scanT = 0.1;
        if (c.on && c.jam === 'none') this.scan(s, c);
      }
      this.player(s, c, dt);
      this.eat(s, c, dt);
      this.jam(s, c, dt);
    }
  }

  private tons(c: SState): number {
    let t = 0;
    for (const e of c.eats) t += e.tons;
    return t;
  }

  /** Rotors: two pairs, each = two crossed toothed bars + a hub (moving slots 4–15). */
  private drawRotors(s: Site, a: number): void {
    const L = s.layout;
    if (!L) return;
    const S = L.shredder;
    const y = S.top - 2.8;
    let i = 4;
    for (let k = 0; k < 4; k++) {
      const v = S.v + (k - 1.5) * 0.95;
      const ang = (k % 2 ? -a : a) + k * 0.4;
      s.part(i++, S.u, y + (k === 1 || k === 2 ? -0.25 : 0), v, S.hu * 2 - 0.2, 0.22, 0.9, ang, 0, 0, 0x6a6f76);
      s.part(i++, S.u, y + (k === 1 || k === 2 ? -0.25 : 0), v, S.hu * 2 - 0.3, 0.9, 0.22, ang, 0, 0, 0x3d4046);
      if (i >= 16) break;
    }
  }

  /** Is LOCAL p inside the kill box (the hole + 6 m above it)? */
  private inBox(s: Site, x: number, y: number, z: number, grow = 0.3): boolean {
    const S = s.layout!.shredder;
    s.toSite(x, z, _uv);
    const ry = y - s.y;
    return Math.abs(_uv.x - S.u) < S.hu + grow && Math.abs(_uv.y - S.v) < S.hv + grow && ry > S.top - 4.5 && ry < S.top + 2.5;
  }

  private scan(s: Site, c: SState): void {
    const ctx = this.sys.ctx;
    const L = s.layout!;
    if (ctx.fleet) {
      s.toWorld(L.shredder.u, L.shredder.top, L.shredder.v, _p);
      ctx.fleet.near(_p, 9, this.near);
      for (const h of this.near) {
        const f = h as FleetVehicle;
        if (!h.alive || f.held || !h.body || c.eats.some((e) => e.fleet === f)) continue;
        if (!this.inBox(s, h.position.x, h.position.y, h.position.z)) continue;
        this.start(s, c, f, -1);
      }
      this.near.length = 0;
    }
    // toppled slabs that fell in
    this.sys.stacks.forEachLive((body, slot) => {
      const t = body.translation(_rv);
      if (!this.inBox(s, t.x, t.y, t.z, 0)) return;
      const sl = this.sys.stacks.takeLive(body);
      if (sl >= 0) this.start(s, c, null, sl);
      void slot;
    });
  }

  private start(s: Site, c: SState, f: FleetVehicle | null, slab: number): void {
    const ctx = this.sys.ctx;
    const e: Eat = { fleet: f, slab, tons: 1.4, depth: 0, sink: 2.2, fire: false, fired: false, p: new THREE.Vector3(), q: new THREE.Quaternion(), color: 0x888888 };
    if (f) {
      e.tons = f.mass / 1000;
      e.sink = Math.max(2, f.half.y * 2 * f.scale + 1.2);
      const cls = f.def.cls as string;
      const fuel = f.def.engine && f.def.sound !== 'electric' && cls !== 'bike';
      e.fire = !!fuel && (Math.random() < YARD.shredFuelChance || /tank/i.test(f.def.id));
      e.p.copy(f.position);
      e.q.copy(f.quaternion);
      e.color = f.paintHex();
      f.setAi('parked');
      f.editorHold(true);
    } else if (slab >= 0) {
      const pool = this.sys.stacks.pool;
      if (pool?.getMatrix(slab, _m)) _m.decompose(e.p, e.q, _s);
      _s.set(1, 1, 1);
    }
    // centre it over the rotors, keep its height (it sinks from where it fell in)
    const S = s.layout!.shredder;
    s.toWorld(S.u, 0, S.v, _p);
    e.p.x += (_p.x - e.p.x) * 0.6;
    e.p.z += (_p.z - e.p.z) * 0.6;
    e.p.y = Math.min(e.p.y, s.y + S.top + 1.5);
    c.eats.push(e);
    ctx.events.emit('scrapyard.shred', { site: s.id, position: e.p, tons: e.tons, phase: 'eat' });
    crunchSound(ctx, e.p, 1);
  }

  private eat(s: Site, c: SState, dt: number): void {
    const ctx = this.sys.ctx;
    const Y = YARD;
    const S = s.layout!.shredder;
    const pull = Y.shredPull * c.speed * (c.jam === 'none' ? 1 : 0);
    c.tickT -= dt;
    c.debrisT -= dt;
    const tick = c.tickT <= 0;
    if (tick) c.tickT = Y.shredTick;
    s.toWorld(S.u, S.top - 1, S.v, _p2);
    for (let i = c.eats.length - 1; i >= 0; i--) {
      const e = c.eats[i];
      if (e.fleet && !e.fleet.alive) {
        c.eats.splice(i, 1);
        continue;
      }
      e.depth += pull * dt;
      // shaking, gnawed, a slow wobble as the teeth bite
      const sh = 0.06 * c.speed + (c.jam !== 'none' ? 0.04 : 0);
      _p.copy(e.p);
      _p.x += (Math.random() - 0.5) * sh;
      _p.z += (Math.random() - 0.5) * sh;
      _p.y = e.p.y - e.depth;
      _e.set(Math.sin(e.depth * 3.1) * 0.06, 0, Math.cos(e.depth * 2.3) * 0.05);
      _q.setFromEuler(_e).premultiply(e.q);
      if (e.fleet) e.fleet.editorPose(_p, _q);
      else if (e.slab >= 0) this.sys.stacks.pool?.set(e.slab, _m.compose(_p, _q, _s));
      if (tick && c.speed > 0.2) {
        try {
          ctx.damage?.apply({ position: _p2, radius: 3, impulse: 0, kind: 'impact', source: 'scrapyard.shredder', damage: 25, push: false, noDedupe: true });
          _n.set(0, 1, 0);
          ctx.fx.sparks(_p2, _n, 1.2);
        } catch {
          /* damage / fx */
        }
      }
      if (e.fire && !e.fired && e.depth > e.sink * 0.35) {
        e.fired = true;
        this.fireball(s, e);
      }
      if (e.depth >= e.sink) {
        this.finish(s, c, e, false);
        c.eats.splice(i, 1);
      }
    }
    // shredded steel out of the side chute
    if (c.eats.length && c.debrisT <= 0 && c.speed > 0.2) {
      c.debrisT = 1 / Y.shredDebrisPerS;
      this.chute(s, c.eats[0].color);
    }
  }

  private chute(s: Site, color: number): void {
    const ctx = this.sys.ctx;
    const S = s.layout!.shredder;
    const debris = ctx.damage?.debris;
    if (!debris) return;
    s.toWorld(S.u + S.pu + 2.4, 2.2, S.v + (Math.random() - 0.5) * 1.6, _p);
    const sp = 8 + Math.random() * 6;
    // out along the site's +u, a little up
    _v.set(s.c * sp, 2 + Math.random() * 3, -s.s * sp);
    _half.set(0.12 + Math.random() * 0.25, 0.05 + Math.random() * 0.08, 0.15 + Math.random() * 0.3);
    debris.spawn({ position: _p, half: _half, look: 'metal', color, velocity: _v, life: 10, settle: 'fade', mass: 30 });
    if (Math.random() < 0.5) {
      _n.set(s.c, 0.4, -s.s);
      try {
        ctx.fx.sparks(_p, _n, 0.6);
      } catch {
        /* fx */
      }
    }
  }

  private fireball(s: Site, e: Eat): void {
    const ctx = this.sys.ctx;
    const S = s.layout!.shredder;
    s.toWorld(S.u, S.top + 1, S.v, _p);
    try {
      if (ctx.fx.blast) ctx.fx.blast({ position: _p, radius: 9, fireball: 4.5, impulse: 6, source: 'scrapyard.shredder', damage: false });
      else ctx.fx.explosionEx?.({ position: _p, radius: 5, kind: 'secondary' });
      ctx.fx.fuelFire?.({ position: _p, size: 3, duration: 5, onWater: false });
    } catch {
      /* fx */
    }
    void e;
  }

  /** Gone through the rotors. */
  private finish(_s: Site, _c: SState, e: Eat, quiet: boolean): void {
    if (e.fleet) {
      try {
        e.fleet.despawn();
      } catch {
        /* gone */
      }
    } else if (e.slab >= 0) this.sys.stacks.pool?.remove(e.slab);
    if (!quiet) this.sys.stats.shredded++;
  }

  /** The player in the box: the car is shredded (split + explode) after 1.5 s, walkers are thrown out. */
  private player(s: Site, c: SState, dt: number): void {
    const ctx = this.sys.ctx;
    const f = this.sys.focus;
    if (!f || !this.inBox(s, f.x, f.y, f.z, 0.2)) {
      c.playerT = 0;
      return;
    }
    if (ctx.game.mode === 'car') {
      if (!ctx.vehicle.active || ctx.vehicle.state.exploded) return;
      c.playerT += dt;
      const b = ctx.vehicle.chassis;
      if (b && c.speed > 0.2) {
        // the teeth have it: pulled down, shaken
        const v = b.linvel(_rv);
        _rv2.x = v.x * 0.9 + (Math.random() - 0.5) * 0.8;
        _rv2.y = Math.min(v.y, -1);
        _rv2.z = v.z * 0.9 + (Math.random() - 0.5) * 0.8;
        b.setLinvel(_rv2, true);
        ctx.cameraRig.shake(0.25, 0.2);
      }
      if (c.playerT > YARD.shredPlayerS) {
        c.playerT = 0;
        const pv = ctx.vehicle as unknown as PlayerVehicle;
        try {
          pv.splitCar(18);
        } catch {
          /* split refused */
        }
        ctx.vehicle.explode();
        this.sys.stats.shredded++;
        ctx.events.emit('toast', { text: '⚙️ SHREDDED' });
      }
      return;
    }
    // on foot / hero / ragdoll: thrown up and out (never gore)
    try {
      const h = ctx.control.active.handoff(this.ho);
      h.velocity.set(s.c * 6, 17, -s.s * 6);
      h.grounded = false;
      ctx.control.active.place(h);
    } catch {
      /* playable */
    }
  }

  private readonly ho = { position: new THREE.Vector3(), velocity: new THREE.Vector3(), yaw: 0, pitch: 0, agl: 0, grounded: true };

  // ─────────────────────────────── jam → explosion ───────────────────────────────
  private jam(s: Site, c: SState, dt: number): void {
    const ctx = this.sys.ctx;
    const Y = YARD;
    const S = s.layout!.shredder;
    s.toWorld(S.u, S.top + 0.5, S.v, _p);
    if (c.jam === 'none') {
      if (this.tons(c) > Y.jamTons) {
        c.jam = 'stall';
        c.jamT = 0;
        this.sys.stats.jammed++;
        ctx.events.emit('scrapyard.shred', { site: s.id, position: _p, tons: this.tons(c), phase: 'jam' });
        ctx.events.emit('toast', { text: '⚠️ SHREDDER JAMMED — get back!' });
      }
      return;
    }
    c.jamT += dt;
    c.alarmT -= dt;
    if (c.alarmT <= 0) {
      c.alarmT = c.jam === 'overload' ? 0.55 : 0.9;
      alarmSound(ctx, _p);
      try {
        ctx.fx.smoke(_p, c.jam === 'overload' ? 1.2 : 0.7);
      } catch {
        /* fx */
      }
    }
    if (c.jam === 'stall' && c.jamT > 1) {
      c.jam = 'overload';
      c.jamT = 0;
    } else if (c.jam === 'overload') {
      ctx.cameraRig.shake(Math.min(0.35, c.jamT * 0.15) * Math.max(0, 1 - s.dist / 200), 0.2);
      if (Math.random() < dt * 14) {
        _n.set(Math.random() - 0.5, 1, Math.random() - 0.5).normalize();
        try {
          ctx.fx.sparks(_p, _n, 1.5);
        } catch {
          /* fx */
        }
      }
      if (c.jamT > Y.jamOverloadS) this.explode(s, c);
    }
  }

  explode(s: Site, c: SState): void {
    const ctx = this.sys.ctx;
    const Y = YARD;
    const L = s.layout!;
    const S = L.shredder;
    s.toWorld(S.u, S.top - 1, S.v, _p);
    c.broken = true;
    c.jam = 'none';
    // what it was chewing flies out
    for (const e of c.eats) {
      if (e.fleet && e.fleet.alive) {
        e.fleet.editorHold(false);
        e.fleet.body?.setLinvel({ x: (Math.random() - 0.5) * 10, y: 14 + Math.random() * 8, z: (Math.random() - 0.5) * 10 }, true);
        e.fleet.explode();
      } else if (e.slab >= 0) this.sys.stacks.pool?.remove(e.slab);
    }
    c.eats.length = 0;
    try {
      if (ctx.fx.blast) ctx.fx.blast({ position: _p, radius: Y.jamBlastR, fireball: 9, tier: 'huge', impulse: 26, source: 'scrapyard.shredder.jam' });
      else ctx.damage?.apply({ position: _p, radius: Y.jamBlastR, impulse: 26, kind: 'explosion', source: 'scrapyard.shredder.jam', legacyEvent: true });
      ctx.fx.fuelFire?.({ position: _p, size: 5, duration: 14, onWater: false });
    } catch {
      /* fx */
    }
    // the plinth breaks into 8 blocks, the hopper walls fly
    const debris = ctx.damage?.debris;
    if (debris) {
      for (let i = 0; i < 8; i++) {
        const gu = (i % 2) - 0.5, gv = ((i >> 1) % 2) - 0.5, gy = i >> 2;
        s.toWorld(S.u + gu * S.pu, 1.5 + gy * 3, S.v + gv * S.pv, _p2);
        _v.subVectors(_p2, _p).setY(0).normalize().multiplyScalar(6 + Math.random() * 8);
        _v.y = 5 + Math.random() * 9;
        _half.set(S.pu * 0.45, 1.4, S.pv * 0.45);
        debris.spawn({ position: _p2, half: _half, look: 'concrete', velocity: _v, mass: 6000, life: 90, settle: 'rubble' });
      }
      for (let i = 0; i < 3; i++) {
        s.toWorld(S.u + (i - 1) * S.hu, S.top + 1.5, S.v - S.hv, _p2);
        _v.set((Math.random() - 0.5) * 18, 16 + Math.random() * 10, (Math.random() - 0.5) * 18);
        _half.set(1.6, 1.4, 0.12);
        debris.spawn({ position: _p2, half: _half, look: 'metal', color: 0xa5582f, velocity: _v, mass: 900, life: 60, settle: 'rubble', hot: 0.6 });
      }
      ctx.damage?.rubble.addPile({ center: s.toWorld(S.u, 0, S.v, _p2), halfX: S.pu, halfZ: S.pv, height: 2.4, yaw: s.yaw, look: 'concrete', smoke: 1 });
    }
    if (s.shredMesh) s.shredMesh.visible = false;
    for (let i = 4; i < 16; i++) s.part(i, 0, -50, 0, 0, 0, 0);
    this.rebuildColliders(s);
    if (s.dist < 160) ctx.game.slowMo(0.35, 1.4);
    ctx.events.emit('bigMoment', { position: _p.clone(), score: 1.8, kind: 'scrapyard.shredder', radius: 24 });
    ctx.events.emit('scrapyard.shred', { site: s.id, position: _p, tons: 0, phase: 'explode' });
    ctx.events.emit('toast', { text: '💥 THE SHREDDER BLEW UP' });
  }

  /** Re-make the shredder's collider entry (broken → none). */
  private rebuildColliders(s: Site): void {
    const ctx = this.sys.ctx;
    if (s.shredStaticId < 0 || !s.layout) return;
    ctx.colliders.remove(s.shredStaticId);
    const o = ctx.origin.offset;
    const L = s.layout;
    const sh = s.toWorld(L.shredder.u, 0, L.shredder.v, _p2);
    const r = 30;
    s.shredStaticId = ctx.colliders.addStatic('scrapyard', { minX: sh.x + o.x - r, maxX: sh.x + o.x + r, minY: s.y - 5, maxY: s.y + 20, minZ: sh.z + o.z - r, maxZ: sh.z + o.z + r }, () => (this.broken(s) ? [] : s.buildShredderColliders(ctx)));
  }

  /** D01 restore / cleanup: whole again. */
  restore(s: Site): void {
    const c = this.st.get(s);
    if (!c) return;
    for (const e of c.eats) this.finish(s, c, e, true);
    c.eats.length = 0;
    c.jam = 'none';
    c.playerT = 0;
    if (!c.broken) return;
    c.broken = false;
    if (s.shredMesh) s.shredMesh.visible = true;
    this.drawRotors(s, c.angle);
    this.rebuildColliders(s);
  }

  /** Spawn queued feeds above the hopper. */
  private feedTick(s: Site, c: SState, dt: number): void {
    const ctx = this.sys.ctx;
    if (!c.feed.length || !ctx.fleet) return;
    for (let i = c.feed.length - 1; i >= 0; i--) {
      const f = c.feed[i];
      f.t -= dt;
      if (f.t > 0) continue;
      c.feed.splice(i, 1);
      const S = s.layout!.shredder;
      s.toWorld(S.u, S.top + 20, S.v, _p);
      // long axis across the hole's long side (u), nose down a little
      const h = ctx.fleet.spawn(f.def, { position: { x: _p.x, y: _p.y, z: _p.z }, yaw: s.yaw + Math.PI / 2 }, { ai: 'none', velocity: _v.set(0, -2, 0) });
      if (!h) continue;
    }
  }

  dispose(): void {
    for (const s of [...this.st.keys()]) this.siteGone(s);
  }
}

