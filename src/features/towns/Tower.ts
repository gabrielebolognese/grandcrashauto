import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { G, RAPIER, groups } from '../../core/Physics';
import { reportError } from '../../core/debugOverlay';
import type { LinkDef, SegmentDef, StructureHandle } from '../collapse/types';
import { TOWNS } from './config';
import { kitMatrix } from './render';
import type { Town, TownSystem } from './TownSystem';

/**
 * S05 · "Water tower flood": a town's 30 m water tower is a D03 structure: an invisible foot, 4 legs (D01 parts, hp
 * `TOWNS.tower.legHp`) and the tank (braces, catwalk, cap, beacon ride with it). Shoot a leg (or blast it) and the
 * whole tower tips over toward it as one rigid block (D03 topple about its foot); when it hits the ground the tank
 * bursts: a 300 m³ wave runs down the main street both ways from the tower (`Flood`): a translucent water front, spray,
 * D01 shoves along the front (radial from the street centre: parked cars slide into the shop windows, people go
 * flying) and the town's parked car bodies get a kick along the street.
 */

const _m = new THREE.Matrix4();
const _inv = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();
const _d = new THREE.Vector3();
const _v = new THREE.Vector3();
const _vel = new THREE.Vector3();

interface Front {
  /** Index along the street polyline (float) and direction (+1 / −1). */
  u: number;
  dir: number;
  done: boolean;
}

export class TownTower {
  handle: StructureHandle | null = null;
  private defs: SegmentDef[] = [];
  /** Kit part indices (into town.L.kit) and their rest offsets per segment. */
  private parts: number[][] = [[], [], [], [], [], []];
  private rel: THREE.Matrix4[][] = [[], [], [], [], [], []];
  private cols: RAPIER_T.Collider[] = [];
  private legBase: THREE.Vector3[] = [];
  private tankPos = new THREE.Vector3();
  private toppled = false;
  private burst = false;
  private slowT = 0;
  // flood
  private floodT = -1;
  private fronts: Front[] = [];
  private tick = 0;
  private origin = 0;

  constructor(
    readonly sys: TownSystem,
    readonly town: Town,
  ) {
    try {
      this.register();
    } catch (err) {
      reportError('[towns] water tower register failed', err);
    }
  }

  get isDown(): boolean {
    return this.toppled;
  }

  private register(): void {
    const ctx = this.sys.ctx;
    const C = ctx.collapse;
    const tw = this.town.L.tower;
    if (!C || !tw) return;
    const o = ctx.origin.offset;
    const L = this.town.L;
    // segment frames (LOCAL): foot, legs ×4, tank
    const frames: { c: THREE.Vector3; h: THREE.Vector3; q: THREE.Quaternion }[] = [];
    frames.push({ c: new THREE.Vector3(tw.x - o.x, tw.y + 0.2, tw.z - o.z), h: new THREE.Vector3(0.2, 0.2, 0.2), q: new THREE.Quaternion() });
    const legs: number[] = [];
    for (let k = 0; k < L.kit.length; k++) {
      const p = L.kit[k];
      if (p.lot <= -2 && p.lot >= -5) legs[-2 - p.lot] = k;
    }
    for (let j = 0; j < 4; j++) {
      const p = L.kit[legs[j]];
      if (!p) return;
      kitMatrix(p, o.x, o.z, _m);
      _m.decompose(_p, _q, _s);
      const centre = new THREE.Vector3(0, 0.5, 0).applyMatrix4(_m);
      frames.push({ c: centre, h: new THREE.Vector3(p.sx / 2, p.sy / 2, p.sz / 2), q: _q.clone() });
      this.legBase.push(new THREE.Vector3(p.x - o.x, p.y, p.z - o.z));
    }
    frames.push({
      c: new THREE.Vector3(tw.x - o.x, tw.y + tw.legH + tw.tankH / 2 + 0.6, tw.z - o.z),
      h: new THREE.Vector3(tw.r, tw.tankH / 2 + 1.4, tw.r),
      q: new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), tw.yaw),
    });
    this.tankPos.copy(frames[5].c);
    // parts → segments with their offsets from the segment frame
    for (let k = 0; k < L.kit.length; k++) {
      const p = L.kit[k];
      let seg = -1;
      if (p.lot <= -2 && p.lot >= -5) seg = 1 + (-2 - p.lot);
      else if (p.lot === -6) seg = 5;
      if (seg < 0) continue;
      const f = frames[seg];
      _inv.compose(f.c, f.q, _s.set(1, 1, 1)).invert();
      const rest = kitMatrix(p, o.x, o.z, new THREE.Matrix4());
      this.parts[seg].push(k);
      this.rel[seg].push(new THREE.Matrix4().multiplyMatrices(_inv, rest));
    }
    const T = TOWNS.tower;
    const mk = (i: number, mass: number, hp: number): SegmentDef => ({
      center: frames[i].c, half: frames[i].h, quat: frames[i].q, mass, hp, material: 'metal',
      write: (si, m) => this.write(si, m),
    });
    this.defs = [mk(0, 2000, Infinity), mk(1, 6000, T.legHp), mk(2, 6000, T.legHp), mk(3, 6000, T.legHp), mk(4, 6000, T.legHp), mk(5, T.tankMass, Infinity)];
    const links: LinkDef[] = [{ a: -1, b: 0, strength: 1 }];
    for (let j = 1; j <= 4; j++) links.push({ a: 0, b: j, strength: 1 }, { a: j, b: 5, strength: 0.25 });
    this.handle = C.register({
      name: `${this.town.site.name} water tower`,
      kind: 'tower',
      segments: this.defs,
      links,
      color: L.style.tower.tank,
      onFall: () => this.onFall(),
      onLand: (p, e) => this.onLand(p, e),
      onRestore: () => this.onRestore(),
    });
  }

  /** D03 → the kit: segment frame × each part's rest offset (null = hide). */
  private write(i: number, m: THREE.Matrix4 | null): void {
    const kit = this.sys.kit;
    const ids = this.town.kitIds;
    const list = this.parts[i];
    if (!list) return;
    for (let k = 0; k < list.length; k++) {
      const id = ids[list[k]];
      if (id < 0) continue;
      if (!m) {
        kit.visible(id, false);
        continue;
      }
      kit.visible(id, true);
      _m.multiplyMatrices(m, this.rel[i][k]);
      kit.matrix(id, _m);
    }
    if (i === 5 && m) this.tankPos.setFromMatrixPosition(m);
  }

  setPhysics(on: boolean): void {
    const ctx = this.sys.ctx;
    const w = ctx.physics?.world;
    if (!w) return;
    if (!on) {
      for (const c of this.cols) {
        try {
          if (w.colliders.contains(c.handle)) w.removeCollider(c, false);
        } catch {
          /* gone */
        }
      }
      this.cols = [];
      return;
    }
    if (this.cols.length || !this.handle) return;
    // stale handles of an earlier visit
    for (const d of this.defs) if (d.colliders) d.colliders.length = 0;
    for (let i = 1; i <= 5; i++) {
      const d = this.defs[i];
      const desc = i === 5 ? RAPIER.ColliderDesc.cylinder(d.half.y, d.half.x) : RAPIER.ColliderDesc.cuboid(d.half.x, d.half.y, d.half.z);
      desc.setTranslation(d.center.x, d.center.y, d.center.z).setRotation({ x: d.quat!.x, y: d.quat!.y, z: d.quat!.z, w: d.quat!.w }).setCollisionGroups(groups(G.WORLD, G.ALL));
      try {
        const c = w.createCollider(desc);
        ctx.physics.tag(c, { kind: 'building', material: 'metal' });
        this.cols.push(c);
        this.handle.bindColliders?.(i, [c.handle]);
      } catch (err) {
        reportError('[towns] tower collider failed', err);
      }
    }
  }

  update(dt: number): void {
    const ctx = this.sys.ctx;
    const h = this.handle;
    if (this.slowT > 0) {
      this.slowT -= ctx.engine.realDt;
      if (this.slowT <= 0) ctx.game.holdTimeScale('towns.tower', null);
    }
    if (h && !this.toppled) {
      for (let j = 1; j <= 4; j++) {
        if (h.alive(j)) continue;
        // a leg is gone: the whole tower tips over toward it
        const b = this.legBase[j - 1];
        const tw = this.town.L.tower!;
        const o = ctx.origin.offset;
        _d.set(b.x - (tw.x - o.x), 0, b.z - (tw.z - o.z));
        if (_d.lengthSq() < 1e-4) _d.set(1, 0, 0);
        this.toppled = true;
        try {
          h.topple?.(_d, { segment: 0, tilt0: 0.06, omega0: 0.08 });
        } catch (err) {
          reportError('[towns] tower topple failed', err);
        }
        this.startFall();
        break;
      }
    }
    if (this.floodT >= 0) this.runFlood(dt);
  }

  /** `towns flood`: shoot out a leg (the one facing `from`, LOCAL, else a seeded one): the tower tips toward it. */
  shootLeg(from?: THREE.Vector3): boolean {
    const h = this.handle;
    if (!h || this.toppled) return false;
    let best = 1, bd = Infinity;
    for (let j = 1; j <= 4; j++) {
      if (!h.alive(j)) continue;
      const b = this.legBase[j - 1];
      const d = from ? b.distanceToSquared(from) : j === 1 + (this.town.site.seed % 4) ? 0 : 1;
      if (d < bd) {
        bd = d;
        best = j;
      }
    }
    try {
      h.breakSegment(best);
    } catch (err) {
      reportError('[towns] leg break failed', err);
      return false;
    }
    return true;
  }

  private startFall(): void {
    const ctx = this.sys.ctx;
    const t = this.town;
    this.sys.labels.setTowerHidden(t.key, true);
    this.sys.stats.towersDown++;
    ctx.events.emit('toast', { text: `💧 The ${t.site.name} water tower is going down!`, ms: 2400 });
    // ASK-T8: the town's crowds (square, shop fronts) pull their phones out and film it going over
    try {
      ctx.npcs?.film?.(this.tankPos, true, 12, 320, 0.7);
    } catch {
      /* C04 */
    }
    // a breath of slow motion when it happens near you
    const p = ctx.control?.active?.focus ?? ctx.engine.camera.position;
    if (p.distanceTo(this.tankPos) < 450 && this.slowT <= 0) {
      ctx.game.holdTimeScale('towns.tower', 0.45);
      this.slowT = 1.6;
    }
  }

  private onFall(): void {
    if (this.toppled) return;
    // D03 brought it down by itself (a blast took several legs): same show
    this.toppled = true;
    this.startFall();
  }

  private onLand(p: THREE.Vector3, energy: number): void {
    if (this.burst || energy < 0.5) return;
    this.burst = true;
    const ctx = this.sys.ctx;
    const tp = this.tankPos.y > p.y + 30 ? p : this.tankPos;
    // the burst: a huge splash where the tank hits + the wave
    try {
      ctx.fx.splash?.({ position: _v.copy(tp), velocity: _vel.set(0, -14, 0), size: 22 });
      ctx.fx.splash?.({ position: _v.copy(tp).add(_d.set(4, 0, -3)), velocity: _vel.set(6, -6, 2), size: 14 });
    } catch {
      /* fx */
    }
    try {
      ctx.damage?.apply({ position: _v.copy(tp), radius: 16, impulse: 14, kind: 'impact', source: 'towns.flood', damage: 30, falloff: 'smooth' });
    } catch {
      /* D01 */
    }
    this.startFlood(tp);
    // ASK-T8: …then run from the wave (a panic down the whole main street)
    try {
      ctx.npcs?.scare?.(_v.copy(tp), 160);
    } catch {
      /* C04 */
    }
    this.sys.stats.floods++;
    ctx.events.emit('towns.flood', { key: this.town.key, name: this.town.site.name, position: _v.copy(tp) });
    ctx.events.emit('toast', { text: `🌊 FLOOD! 300 m³ down the main street of ${this.town.site.name}`, ms: 2600 });
  }

  private onRestore(): void {
    this.toppled = false;
    this.burst = false;
    this.floodT = -1;
    this.fronts.length = 0;
    this.sys.labels.setTowerHidden(this.town.key, false);
    this.sys.flood?.clear(this.town.key);
  }

  /** The wave starts at the street point nearest the landing tank and runs both ways along the main street. */
  private startFlood(at: THREE.Vector3): void {
    const st = this.town.L.street;
    const o = this.sys.ctx.origin.offset;
    let bi = 0, bd = Infinity;
    for (let i = 0; i < st.length / 3; i++) {
      const dx = st[i * 3] - o.x - at.x, dz = st[i * 3 + 1] - o.z - at.z;
      const d = dx * dx + dz * dz;
      if (d < bd) {
        bd = d;
        bi = i;
      }
    }
    this.origin = bi;
    this.fronts = [{ u: bi, dir: 1, done: false }, { u: bi, dir: -1, done: false }];
    this.floodT = 0;
    this.tick = 0;
  }

  private runFlood(dt: number): void {
    const ctx = this.sys.ctx;
    const T = TOWNS.tower;
    this.floodT += dt;
    const st = this.town.L.street;
    const n = st.length / 3;
    const o = ctx.origin.offset;
    const life = T.seconds;
    const k = Math.max(0, 1 - this.floodT / life);
    this.tick -= dt;
    const pulse = this.tick <= 0;
    if (pulse) this.tick = 0.12;
    let alive = 0;
    for (let f = 0; f < this.fronts.length; f++) {
      const fr = this.fronts[f];
      if (fr.done) continue;
      // decelerating front (m/s → samples of 10 m)
      fr.u += (fr.dir * T.floodSpeed * (0.35 + 0.65 * k) * dt) / 10;
      const dist = Math.abs(fr.u - this.origin) * 10;
      if (fr.u <= 0 || fr.u >= n - 1 || dist > T.floodReach || k <= 0) {
        fr.done = true;
        this.sys.flood?.setFront(this.town.key, f, null);
        continue;
      }
      alive++;
      const i = Math.floor(fr.u), u = fr.u - i;
      const x = st[i * 3] + (st[i * 3 + 3] - st[i * 3]) * u - o.x;
      const z = st[i * 3 + 1] + (st[i * 3 + 4] - st[i * 3 + 1]) * u - o.z;
      const y = st[i * 3 + 2] + (st[i * 3 + 5] - st[i * 3 + 2]) * u;
      let tx = (st[i * 3 + 3] - st[i * 3]) * fr.dir, tz = (st[i * 3 + 4] - st[i * 3 + 1]) * fr.dir;
      const tl = Math.sqrt(tx * tx + tz * tz) || 1;
      tx /= tl;
      tz /= tl;
      const hgt = 0.4 + 1.6 * k;
      this.sys.flood?.setFront(this.town.key, f, { x, y, z, tx, tz, h: hgt, w: 2 * (this.town.L.half + 6), len: 10 + 8 * k });
      if (!pulse) continue;
      // shove what stands in the front: D01 radial pushes from the street centre (sideways into the shops) + an
      // along-street kick for the parked cars; spray at the front
      try {
        ctx.damage?.apply({ position: _v.set(x, y + 0.6, z), radius: 13, impulse: 4 + 6 * k, kind: 'impact', source: 'towns.flood', damage: 2, falloff: 'smooth' });
      } catch {
        /* D01 */
      }
      this.sys.cars.push(x, z, 13, tx, tz, T.push * (0.4 + 0.6 * k) * 0.12);
      if (Math.random() < 0.7) {
        try {
          ctx.fx.splash?.({ position: _v.set(x + (Math.random() - 0.5) * 8, y + 0.3, z + (Math.random() - 0.5) * 8), velocity: _vel.set(tx * 9, 4, tz * 9), size: 4 + 4 * k });
        } catch {
          /* fx */
        }
      }
    }
    if (!alive) {
      this.floodT = -1;
      this.sys.flood?.clear(this.town.key);
    }
  }

  dispose(): void {
    const ctx = this.sys.ctx;
    if (this.slowT > 0) ctx.game.holdTimeScale('towns.tower', null);
    this.sys.flood?.clear(this.town.key);
    this.setPhysics(false);
    try {
      this.handle?.unregister();
    } catch {
      /* gone */
    }
    this.handle = null;
  }
}
