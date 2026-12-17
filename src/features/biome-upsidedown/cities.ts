import type RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { G, groups, RAPIER as R } from '../../core/Physics';
import { len2 } from '../../core/math';
import type { GameContext } from '../../game/contracts';
import { CEIL, type CeilBlock, type CeilCity, type CeilPlate } from '../../terrain/gen/ceiling';
import type { DestructibleHandle } from '../damage/types';
import type { Ceiling } from './ceiling';
import { UC } from './config';
import { boxGeometry, spikeGeometry, towerGeometry } from './geo';

/**
 * B24 · inverted cities: on 1 plate in 3 a street grid of blocks hangs under the ceiling: a deck on two anchor pylons,
 * 1–2 pastel towers hanging from it (roofs pointing at the ground, windows shining DOWN at night), the Inverted
 * Cathedral's 400 m spire on some. ONE instanced mesh for the towers, one for decks + pylons, one for spires.
 * Destruction: every anchor pylon is a D01 handle (within handleDist); with both pylons of a block gone the block
 * falls as one rigid piece (tilting a little), 2–3 km down, roofs first, and IMPALES the meadow: towers punch in, a
 * crater, a blast, the dust ring; in a lake a splash. `drop()` snaps every pylon of a city in a wave from the centre:
 * the rain of buildings (staggered 0.2–1.5 s). Broken state is per session until a world restore.
 */

/** Pastel tower palette (linear via THREE.Color): coral, peach, mint, cream, lilac. */
const PALETTE = [0xff7a6b, 0xffb38a, 0x9ee0c8, 0xfff4e0, 0xb8a6e8].map((h) => new THREE.Color(h));
const DECK = new THREE.Color(0xb8b0c8);
const PYLON = new THREE.Color(0x8a86a8);
const CHAR = new THREE.Color(0.55, 0.5, 0.5);

type BState = 'standing' | 'waiting' | 'falling' | 'landed';

interface BlockRT {
  B: CeilBlock;
  pylon: [boolean, boolean];
  state: BState;
  /** waiting: seconds left; falling: time falling. */
  t: number;
  /** Pivot (deck centre, ABSOLUTE) and its fall. */
  px: number;
  py: number;
  pz: number;
  vy: number;
  q: THREE.Quaternion;
  axis: THREE.Vector3;
  spin: number;
  /** Ground under the block (m), impale depth (m), landed sink progress. */
  ground: number;
  sink: number;
  sunk: number;
  water: boolean;
}

interface CityRT {
  P: CeilPlate;
  C: CeilCity;
  blocks: BlockRT[];
  /** Pylon handles (key b·2 + k). */
  handles: Map<number, DestructibleHandle>;
  cols: RAPIER.Collider[];
  colDirty: boolean;
  near: boolean;
  dropped: boolean;
  landed: number;
  impacts: number;
}

/** Persistent broken state per city (plate key): pylons down + block poses. Cleared by a world restore. */
interface Broken {
  blocks: BlockRT[];
  dropped: boolean;
  landed: number;
  impacts: number;
}

const _m = new THREE.Matrix4();
const _mb = new THREE.Matrix4();
const _ml = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();
const _y = new THREE.Vector3(0, 1, 0);
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _c = new THREE.Color();
const _q2 = new THREE.Quaternion();

export class Cities {
  readonly towers: THREE.InstancedMesh;
  readonly struct: THREE.InstancedMesh;
  readonly spires: THREE.InstancedMesh;
  readonly cities = new Map<number, CityRT>();
  private broken = new Map<number, Broken>();
  private dirty = true;
  private falling = 0;
  private pending: { city: number; key: number }[] = [];
  readonly stats = { cities: 0, towers: 0, falling: 0, landed: 0, handles: 0, colliders: 0 };
  /** Set by the system: sounds / moments. */
  onPylon: ((at: THREE.Vector3) => void) | null = null;
  onFall: ((at: THREE.Vector3, size: number) => void) | null = null;
  onLand: ((at: THREE.Vector3, size: number, water: boolean, first: boolean) => void) | null = null;
  /** Falling pieces drawn this frame (instance indices). */
  private live: { b: BlockRT; city: CityRT }[] = [];

  constructor(
    readonly ctx: GameContext,
    readonly ceil: Ceiling,
  ) {
    const mk = (g: THREE.BufferGeometry, cap: number, name: string) => {
      const m = new THREE.InstancedMesh(g, ceil.mat, cap);
      m.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(cap * 3).fill(1), 3);
      m.count = 0;
      m.frustumCulled = false;
      m.name = `upsidedown.city.${name}`;
      m.userData.owner = 'upsidedown';
      return m;
    };
    this.towers = mk(towerGeometry(), 640, 'towers');
    this.struct = mk(boxGeometry(), 960, 'decks');
    this.spires = mk(spikeGeometry(10, 12, 0, 1, 1), 16, 'spires');
  }

  init(): void {
    for (const m of [this.towers, this.struct, this.spires]) {
      m.visible = false;
      this.ctx.engine.scene.add(m);
    }
  }

  private on = false;

  setActive(on: boolean): void {
    this.on = on;
    for (const m of [this.towers, this.struct, this.spires]) m.visible = on && m.count > 0;
    if (!on) {
      for (const c of this.cities.values()) this.dropCity(c);
      this.cities.clear();
      this.dirty = true;
    }
  }

  // ─────────────────────────────── set of cities ───────────────────────────────

  refresh(fx: number, fz: number): void {
    const seen = new Set<number>();
    for (const rt of this.ceil.plates.values()) {
      const C = rt.P.city;
      if (!rt.ok || !C) continue;
      const d = len2(C.ax - fx, C.az - fz);
      if (d > UC.cityView) continue;
      seen.add(rt.P.key);
      let c = this.cities.get(rt.P.key);
      if (!c) {
        c = this.makeCity(rt.P, C);
        this.cities.set(rt.P.key, c);
        this.dirty = true;
      }
      const near = d < UC.cityColliderDist + C.R;
      if (near !== c.near) {
        c.near = near;
        c.colDirty = true;
      }
      this.refreshHandles(c, fx, fz);
      if (c.colDirty) this.rebuildColliders(c);
    }
    for (const [k, c] of this.cities) {
      if (seen.has(k)) continue;
      if (c.blocks.some((b) => b.state === 'falling' || b.state === 'waiting')) continue;
      this.dropCity(c);
      this.cities.delete(k);
      this.dirty = true;
    }
    this.stats.cities = this.cities.size;
  }

  private makeCity(P: CeilPlate, C: CeilCity): CityRT {
    const br = this.broken.get(P.key);
    const blocks: BlockRT[] = br
      ? br.blocks
      : C.blocks.map((B) => ({ B, pylon: [true, true] as [boolean, boolean], state: 'standing' as BState, t: 0, px: B.ax, py: B.deckY - CEIL.deckT / 2, pz: B.az, vy: 0, q: new THREE.Quaternion(), axis: new THREE.Vector3(1, 0, 0), spin: 0, ground: 0, sink: 0, sunk: 0, water: false }));
    return { P, C, blocks, handles: new Map(), cols: [], colDirty: true, near: false, dropped: br?.dropped ?? false, landed: br?.landed ?? 0, impacts: br?.impacts ?? 0 };
  }

  private remember(c: CityRT): void {
    this.broken.set(c.P.key, { blocks: c.blocks, dropped: c.dropped, landed: c.landed, impacts: c.impacts });
  }

  private dropCity(c: CityRT): void {
    for (const h of c.handles.values()) {
      try {
        h.unregister();
      } catch {
        /* gone */
      }
    }
    c.handles.clear();
    for (const col of c.cols) this.ctx.physics.removeCollider(col);
    c.cols.length = 0;
  }

  /** World restore: every city hangs again. */
  restore(): void {
    this.broken.clear();
    for (const c of this.cities.values()) this.dropCity(c);
    this.cities.clear();
    this.dirty = true;
  }

  // ─────────────────────────────── D01 pylons ───────────────────────────────

  private refreshHandles(c: CityRT, fx: number, fz: number): void {
    const dmg = this.ctx.damage;
    if (!dmg) return;
    const near = len2(c.C.ax - fx, c.C.az - fz) < UC.handleDist + c.C.R;
    const o = this.ctx.origin.offset;
    if (!near) {
      if (c.handles.size) {
        for (const h of c.handles.values()) {
          try {
            h.unregister();
          } catch {
            /* gone */
          }
        }
        c.handles.clear();
      }
      return;
    }
    for (let bi = 0; bi < c.blocks.length; bi++) {
      const b = c.blocks[bi];
      for (let k = 0; k < 2; k++) {
        const key = bi * 2 + k;
        if (!b.pylon[k] || b.state !== 'standing') {
          const h = c.handles.get(key);
          if (h) {
            try {
              h.unregister();
            } catch {
              /* gone */
            }
            c.handles.delete(key);
          }
          continue;
        }
        if (c.handles.has(key)) continue;
        const py = b.B.pylons[k];
        const cityKey = c.P.key;
        const h = dmg.register({
          kind: 'structure',
          material: 'concrete',
          center: new THREE.Vector3(py.ax - o.x, b.B.deckY + b.B.pylonLen / 2, py.az - o.z),
          half: new THREE.Vector3(8, b.B.pylonLen / 2, 8),
          yaw: -c.C.yaw,
          hp: UC.pylonHp,
          owner: this,
          height: b.B.pylonLen,
          onHit: () => {},
          onDestroyed: () => {
            this.pending.push({ city: cityKey, key });
          },
        });
        c.handles.set(key, h);
      }
    }
    this.stats.handles = 0;
    for (const cc of this.cities.values()) this.stats.handles += cc.handles.size;
  }

  /** Snap one pylon (D01 death or a command): FX, and the block goes when both are gone. */
  private breakPylon(c: CityRT, bi: number, k: number, delay = -1): void {
    const b = c.blocks[bi];
    if (!b || !b.pylon[k] || b.state !== 'standing') return;
    b.pylon[k] = false;
    const o = this.ctx.origin.offset;
    const py = b.B.pylons[k];
    _v.set(py.ax - o.x, b.B.deckY + b.B.pylonLen * 0.5, py.az - o.z);
    this.onPylon?.(_v);
    try {
      this.ctx.damage?.debris.burst(_v.clone(), { count: 8, size: 4, look: 'concrete', speed: 18 });
    } catch {
      /* pool full */
    }
    if (!b.pylon[0] && !b.pylon[1]) {
      b.state = 'waiting';
      const [a, z] = UC.cityStagger;
      b.t = delay >= 0 ? delay : a + Math.random() * (z - a);
    }
    const h = c.handles.get(bi * 2 + k);
    if (h) {
      try {
        h.unregister();
      } catch {
        /* gone */
      }
      c.handles.delete(bi * 2 + k);
    }
    c.colDirty = true;
    this.dirty = true;
    this.remember(c);
  }

  /** The rain of buildings: every pylon of a city snaps in a wave from its centre; returns the blocks that go. */
  drop(c: CityRT): number {
    let n = 0;
    const [a, z] = UC.cityStagger;
    for (let bi = 0; bi < c.blocks.length; bi++) {
      const b = c.blocks[bi];
      if (b.state !== 'standing') continue;
      const dc = len2(b.B.ax - c.C.ax, b.B.az - c.C.az) / Math.max(1, c.C.R);
      const delay = a + (z - a) * (0.15 * Math.random() + 0.85 * dc);
      b.pylon[0] = true;
      b.pylon[1] = true;
      this.breakPylon(c, bi, 0, delay);
      this.breakPylon(c, bi, 1, delay);
      n++;
    }
    c.dropped = true;
    this.remember(c);
    return n;
  }

  /** The city nearest to an ABSOLUTE point (accepted plates within reach), or null. */
  nearest(ax: number, az: number): CityRT | null {
    let best: CityRT | null = null;
    let bd = Infinity;
    for (const c of this.cities.values()) {
      const d = len2(c.C.ax - ax, c.C.az - az);
      if (d < bd) {
        bd = d;
        best = c;
      }
    }
    return best;
  }

  // ─────────────────────────────── simulation ───────────────────────────────

  update(dt: number): void {
    while (this.pending.length) {
      const p = this.pending.pop()!;
      const c = this.cities.get(p.city);
      if (c) this.breakPylon(c, p.key >> 1, p.key & 1);
    }
    let falling = 0;
    const o = this.ctx.origin.offset;
    for (const c of this.cities.values()) {
      for (const b of c.blocks) {
        if (b.state === 'waiting') {
          if ((b.t -= dt) <= 0) this.startFall(c, b);
          falling++;
        } else if (b.state === 'falling') {
          falling++;
          b.t += dt;
          b.vy -= 9.81 * UC.cityG * dt;
          b.vy = Math.max(b.vy, -170);
          b.py += b.vy * dt;
          _q.setFromAxisAngle(b.axis, b.spin * dt);
          b.q.premultiply(_q);
          // the lowest roof reaches the ground?
          if (this.lowest(b) <= b.ground) this.land(c, b, o);
        } else if (b.state === 'landed' && b.sunk < b.sink) {
          // towers punch into the meadow
          const step = Math.min(b.sink - b.sunk, dt * (b.sink * 3));
          b.sunk += step;
          b.py -= step;
          falling++;
        }
      }
    }
    this.falling = falling;
    if (this.dirty) this.rebuild();
    else if (falling) this.writeMoving();
    this.stats.falling = falling;
  }

  private startFall(c: CityRT, b: BlockRT): void {
    b.state = 'falling';
    b.t = 0;
    b.vy = -2;
    const a = Math.random() * Math.PI * 2;
    b.axis.set(Math.cos(a), 0, Math.sin(a));
    b.spin = (0.02 + Math.random() * 0.05) * (Math.random() < 0.5 ? -1 : 1);
    const o = this.ctx.origin.offset;
    let g = 0;
    try {
      g = this.ctx.world.groundHeightAt(b.px - o.x, b.pz - o.z);
    } catch {
      g = 150;
    }
    b.water = false;
    try {
      const wi = this.ctx.terrain?.waterInfo?.(b.px - o.x, b.pz - o.z);
      if (wi && wi.kind !== 'none' && Number.isFinite(wi.level) && wi.level > g) {
        b.water = true;
        g = wi.level;
      }
    } catch {
      /* no water info */
    }
    b.ground = g;
    const T = b.B.towers;
    let hmax = 0;
    for (const t of T) hmax = Math.max(hmax, t.h);
    b.sink = b.water ? hmax * 0.7 : hmax * (0.22 + Math.random() * 0.12);
    b.sunk = 0;
    c.colDirty = true;
    this.dirty = true;
    _v.set(b.px - o.x, b.py, b.pz - o.z);
    this.onFall?.(_v, hmax);
  }

  /** Lowest point of a block (its deepest roof / mast, or the spire tip), m. */
  private lowest(b: BlockRT): number {
    let low = b.py - CEIL.deckT / 2;
    for (const t of b.B.towers) {
      _v.set(t.ax - b.B.ax, -CEIL.deckT / 2 - t.h * 1.13, t.az - b.B.az).applyQuaternion(b.q);
      low = Math.min(low, b.py + _v.y);
    }
    if (b.B.cathedral) low = Math.min(low, b.py - CEIL.deckT / 2 - (b.B.towers[0]?.h ?? 0) + 30 - 240);
    return low;
  }

  private land(c: CityRT, b: BlockRT, o: THREE.Vector3): void {
    b.state = 'landed';
    b.py += b.ground - this.lowest(b);
    b.vy = 0;
    c.landed++;
    c.colDirty = true;
    this.dirty = true;
    const T = b.B.towers;
    let hmax = 0;
    let wsum = 0;
    for (const t of T) {
      hmax = Math.max(hmax, t.h);
      wsum += t.w;
    }
    const at = new THREE.Vector3(b.px - o.x, b.ground + 2, b.pz - o.z);
    const first = c.impacts < 6;
    c.impacts++;
    this.onLand?.(at, hmax + wsum * 0.5, b.water, first);
    // the crater (rate-limited: the tallest blocks and every third one)
    if (!b.water && (hmax > 70 || c.landed % 3 === 1) && c.landed < 40) {
      try {
        this.ctx.terrain?.addModifier?.({ kind: 'crater', ax: b.px, az: b.pz, r: 18 + wsum * 0.35, depth: 4 + hmax * 0.05, source: 'upsidedown' });
      } catch {
        /* no W06 */
      }
    }
    this.remember(c);
  }

  // ─────────────────────────────── drawing ───────────────────────────────

  private writeBlock(c: CityRT, b: BlockRT, ax: number, az: number, counts: { t: number; s: number; p: number }, moving: boolean): void {
    const C = c.C;
    _p.set(b.px - ax, b.py, b.pz - az);
    _s.set(1, 1, 1);
    _mb.compose(_p, b.q, _s);
    _q.setFromAxisAngle(_y, -C.yaw);
    const charred = b.state === 'landed';
    // deck
    if (counts.s < this.struct.instanceMatrix.count) {
      _p.set(0, 0, 0);
      _s.set(CEIL.deck, CEIL.deckT, CEIL.deck);
      _ml.compose(_p, _q, _s);
      _m.multiplyMatrices(_mb, _ml);
      this.struct.setMatrixAt(counts.s, _m);
      this.struct.setColorAt(counts.s, charred ? _c.copy(DECK).multiply(CHAR) : DECK);
      counts.s++;
    }
    // pylons (standing blocks only: a falling deck left them behind)
    if (!moving && b.state === 'standing') {
      for (let k = 0; k < 2; k++) {
        if (!b.pylon[k] || counts.s >= this.struct.instanceMatrix.count) continue;
        const py = b.B.pylons[k];
        _p.set(py.ax - b.B.ax, CEIL.deckT / 2 + b.B.pylonLen / 2 + 20, py.az - b.B.az);
        _s.set(14, b.B.pylonLen + 40, 14);
        _ml.compose(_p, _q, _s);
        _m.multiplyMatrices(_mb, _ml);
        this.struct.setMatrixAt(counts.s, _m);
        this.struct.setColorAt(counts.s, PYLON);
        counts.s++;
      }
    }
    // towers hang from the deck's underside; landed + settled ones are dead: charred plain blocks (no window glow:
    // the lights die on impact), their roofs buried in the meadow
    const dead = b.state === 'landed' && b.sunk >= b.sink;
    for (const t of b.B.towers) {
      if (dead) {
        if (counts.s >= this.struct.instanceMatrix.count) break;
        _p.set(t.ax - b.B.ax, -CEIL.deckT / 2 - t.h / 2, t.az - b.B.az);
        _s.set(t.w, t.h, t.d);
        _ml.compose(_p, _q, _s);
        _m.multiplyMatrices(_mb, _ml);
        this.struct.setMatrixAt(counts.s, _m);
        _c.copy(PALETTE[t.color % PALETTE.length]).multiply(CHAR);
        this.struct.setColorAt(counts.s, _c);
        counts.s++;
        continue;
      }
      if (counts.t >= this.towers.instanceMatrix.count) break;
      _p.set(t.ax - b.B.ax, -CEIL.deckT / 2, t.az - b.B.az);
      _s.set(t.w, t.h, t.d);
      _ml.compose(_p, _q, _s);
      _m.multiplyMatrices(_mb, _ml);
      this.towers.setMatrixAt(counts.t, _m);
      _c.copy(PALETTE[t.color % PALETTE.length]);
      if (charred) _c.multiply(CHAR).multiplyScalar(1.25);
      this.towers.setColorAt(counts.t, _c);
      counts.t++;
    }
    // the cathedral's spire under its tower
    if (b.B.cathedral && counts.p < this.spires.instanceMatrix.count) {
      const T0 = b.B.towers[0];
      _p.set(0, -CEIL.deckT / 2 - T0.h + 30, 0);
      _s.set(26, 240, 26);
      _ml.compose(_p, _q, _s);
      _m.multiplyMatrices(_mb, _ml);
      this.spires.setMatrixAt(counts.p, _m);
      this.spires.setColorAt(counts.p, _c.setRGB(1, 1, 1));
      counts.p++;
    }
  }

  private rebuild(): void {
    this.dirty = false;
    const ax = this.ceil.anchorX;
    const az = this.ceil.anchorZ;
    const counts = { t: 0, s: 0, p: 0 };
    this.live.length = 0;
    for (const c of this.cities.values()) {
      for (const b of c.blocks) {
        const moving = b.state === 'falling' || (b.state === 'landed' && b.sunk < b.sink);
        if (moving) this.live.push({ b, city: c });
        else this.writeBlock(c, b, ax, az, counts, false);
      }
    }
    // the moving blocks last: writeMoving rewrites exactly this tail every frame
    this.movingFrom = { ...counts };
    for (const l of this.live) this.writeBlock(l.city, l.b, ax, az, counts, true);
    const o = this.ctx.origin.offset;
    for (const m of [this.towers, this.struct, this.spires]) {
      m.instanceMatrix.needsUpdate = true;
      if (m.instanceColor) m.instanceColor.needsUpdate = true;
      m.position.set(ax - o.x, 0, az - o.z);
    }
    this.towers.count = counts.t;
    this.struct.count = counts.s;
    this.spires.count = counts.p;
    for (const m of [this.towers, this.struct, this.spires]) m.visible = this.on && m.count > 0;
    this.stats.towers = counts.t;
  }

  private movingFrom = { t: 0, s: 0, p: 0 };
  private movingCounts = { t: 0, s: 0, p: 0 };

  private writeMoving(): void {
    // a block that stopped moving: one full rebuild puts it with the static ones
    for (const l of this.live) {
      const b = l.b;
      if (!(b.state === 'falling' || (b.state === 'landed' && b.sunk < b.sink))) {
        this.rebuild();
        return;
      }
    }
    const counts = this.movingCounts;
    counts.t = this.movingFrom.t;
    counts.s = this.movingFrom.s;
    counts.p = this.movingFrom.p;
    const ax = this.ceil.anchorX;
    const az = this.ceil.anchorZ;
    for (const l of this.live) this.writeBlock(l.city, l.b, ax, az, counts, true);
    this.towers.instanceMatrix.needsUpdate = true;
    this.struct.instanceMatrix.needsUpdate = true;
    this.spires.instanceMatrix.needsUpdate = true;
  }

  /** Anchor moved (ceiling rescan): rewrite everything. */
  markDirty(): void {
    this.dirty = true;
  }

  // ─────────────────────────────── colliders ───────────────────────────────

  private rebuildColliders(c: CityRT): void {
    c.colDirty = false;
    for (const col of c.cols) this.ctx.physics.removeCollider(col);
    c.cols.length = 0;
    if (!c.near) return;
    const o = this.ctx.origin.offset;
    const W = this.ctx.physics.world;
    const add = (cx: number, cy: number, cz: number, hx: number, hy: number, hz: number, q: THREE.Quaternion) => {
      const d = R.ColliderDesc.cuboid(hx, hy, hz).setTranslation(cx - o.x, cy, cz - o.z).setRotation({ x: q.x, y: q.y, z: q.z, w: q.w });
      d.setCollisionGroups(groups(G.WORLD)).setFriction(0.8);
      const col = W.createCollider(d);
      this.ctx.physics.tag(col, { kind: 'building', material: 'concrete', data: { upsidedown: 'city' } });
      c.cols.push(col);
    };
    _q.setFromAxisAngle(_y, -c.C.yaw);
    for (const b of c.blocks) {
      if (b.state === 'falling' || b.state === 'waiting') continue;
      const qq = _q2.multiplyQuaternions(b.q, _q);
      const piv = (lx: number, ly: number, lz: number) => _w.set(lx, ly, lz).applyQuaternion(b.q);
      piv(0, 0, 0);
      add(b.px + _w.x, b.py + _w.y, b.pz + _w.z, CEIL.deck / 2, CEIL.deckT / 2, CEIL.deck / 2, qq);
      if (b.state === 'standing') {
        for (let k = 0; k < 2; k++) {
          if (!b.pylon[k]) continue;
          const py = b.B.pylons[k];
          add(py.ax, b.B.deckY + b.B.pylonLen / 2 + 20, py.az, 7, b.B.pylonLen / 2 + 20, 7, _q);
        }
      }
      for (const t of b.B.towers) {
        piv(t.ax - b.B.ax, -CEIL.deckT / 2 - t.h / 2, t.az - b.B.az);
        add(b.px + _w.x, b.py + _w.y, b.pz + _w.z, t.w / 2, t.h / 2, t.d / 2, qq);
      }
    }
    this.stats.colliders = 0;
    for (const cc of this.cities.values()) this.stats.colliders += cc.cols.length;
  }

  dispose(): void {
    for (const c of this.cities.values()) this.dropCity(c);
    this.cities.clear();
    for (const m of [this.towers, this.struct, this.spires]) {
      m.removeFromParent();
      m.geometry.dispose();
    }
  }

  get anyFalling(): boolean {
    return this.falling > 0;
  }
}
