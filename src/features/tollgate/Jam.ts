import * as THREE from 'three';
import { reportError } from '../../core/debugOverlay';
import type { GameContext } from '../../game/contracts';
import { TOLL, tollPointAt, type TollGate, type TollPt } from '../../highway/net/tollgate';
import { laneStart, laneWOf, outerOf, type EdgeRoute } from '../../highway/net/route';
import type { TrafficSystem } from '../traffic/TrafficSystem';
import type { Lane, Road } from '../traffic/Lanes';
import { F_ALIVE, F_HAZARD, F_PHYS, F_SCRIPTED, F_WRECK } from '../traffic/TrafficSim';
import { kindOf, type KindId } from '../traffic/kinds';
import { TOLLCFG } from './config';
import { JAM_U, type TollKit } from './kit';
import type { ReceiptKind } from './Receipt';

/**
 * T5-N08 · the holiday jam in front of a toll plaza (outbound side only):
 *  - DORMANT: one InstancedMesh of jam cars (≤ jamMax) on the outbound lanes behind the plaza. Stop-and-go waves, paint,
 *    size class, roof boxes, wobble and brake lights are all in the vertex shader (kit `jam`, JAM_U clock): a car creeps
 *    spacing / 3 per cycle; every 3 cycles a slot hands its look to the slot ahead (a seamless conveyor), so the wave
 *    travels back up the jam at cycle·wave and no CPU runs per frame.
 *  - PROMOTION: slots within `promoteR` of the player (and the jam head when near) become real R04 cars at the same
 *    spot (hidden instance + `sim.spawnAt`, crawling), ≤ promotePerFrame per frame; they turn dormant again once the
 *    player is beyond `unpromoteR` (intact cars removed; wrecks stay real and their slot stays empty).
 *  - The tanker queue: 12 R04 tankers in the outermost booth lane, hazards on; any blast within chainR sets the next
 *    one cooking (R04 tanker roulette, `cookOff`) with burning fuel running under it.
 *  - People out of their cars (C04 crowd area along the shoulder near you), phones up when you pass fast (camera
 *    flashes: one pooled additive Points draw), horns answering down the queue.
 */

export interface JamHooks {
  count(kind: ReceiptKind, n: number, at: THREE.Vector3): void;
}

const _p: TollPt = { x: 0, y: 0, z: 0, tx: 0, tz: 1, bank: 0 };
const _v = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _s = new THREE.Vector3(1, 1, 1);
const _m = new THREE.Matrix4();
const _evP = new THREE.Vector3();
const _fire = new THREE.Vector3();
const UP = new THREE.Vector3(0, 1, 0);
const FLASHES = 32;

export class Jam {
  readonly root = new THREE.Group();
  mesh: THREE.InstancedMesh | null = null;
  private slotAttr: THREE.InstancedBufferAttribute | null = null;
  private slot: Float32Array = new Float32Array(0);
  /** per slot: distance behind the head (m), lane, station */
  private d: Float32Array = new Float32Array(0);
  private laneOf: Uint8Array = new Uint8Array(0);
  private nSlots = 0;
  private promoted: Int32Array = new Int32Array(0);
  private pSeed: Float32Array = new Float32Array(0);
  /** ABSOLUTE spawn point of each promoted car */
  private spX: Float64Array = new Float64Array(0);
  private spZ: Float64Array = new Float64Array(0);
  private gone: Uint8Array = new Uint8Array(0);
  private slotDirty = false;
  private σ: number;
  private head: number;
  private latOf: number[] = [];
  private len = 0;
  /** tankers: R04 car ids + seeds, cooking flags */
  tankers: { i: number; seed: number; cooking: boolean; counted: boolean }[] = [];
  private tankerT = 0;
  private crowdId = -1;
  private crowdD = 0;
  private crowdT = 0;
  private filmT = 0;
  private honkT = 0;
  private flash: THREE.Points | null = null;
  private flashPos = new Float32Array(FLASHES * 3);
  private flashLife = new Float32Array(FLASHES);
  private flashAttr: THREE.BufferAttribute | null = null;
  private flashN = 0;
  private flashT = 0;
  private offs: (() => void)[] = [];
  private scanT = 0;
  private pendingChain: { i: number; seed: number; t: number }[] = [];
  /** cleared by `toll jam clear` */
  on = true;
  readonly stats = { dormant: 0, promoted: 0, tankers: 0, tankersGone: 0, people: 0 };

  constructor(private ctx: GameContext, readonly g: TollGate, readonly r: EdgeRoute, private kit: TollKit, private hooks: JamHooks) {
    this.σ = g.out;
    this.head = g.jamB;
    const o = ctx.origin.offset;
    this.root.position.set(g.cx - o.x, 0, g.cz - o.z);
    this.root.name = `tollgate.jam.${g.id}`;
    this.root.userData.owner = 'tollgate';
    const laneW = laneWOf(r.cls), a0 = laneStart(r.cls);
    for (let k = 0; k < g.K; k++) this.latOf.push(a0 + (k + 0.5) * laneW);
    this.len = Math.abs(g.jamB - g.jamA);
    this.offs.push(ctx.events.on('explosion', (e) => this.onBlast(e.position, e.radius)));
  }

  build(): void {
    const g = this.g, C = TOLLCFG;
    const q = this.ctx.quality.current as { npcCount?: number; viewDistance?: number };
    const phone = (q.viewDistance ?? 1000) < 700;
    const max = Math.max(60, Math.round(C.jamMax * (phone ? 0.5 : 1)));
    const sp = C.jamSpacing;
    const K = g.K;
    const perLane = Math.max(1, Math.min(Math.floor((this.len - 8) / sp), Math.floor(max / K)));
    const slotsD: number[] = [], slotsK: number[] = [];
    for (let k = 0; k < K; k++) for (let j = 0; j < perLane; j++) {
      const d = 8 + j * sp + k * 3.3;
      if (d > this.len) break;
      slotsD.push(d);
      slotsK.push(k);
    }
    const n = slotsD.length;
    this.nSlots = n;
    this.d = new Float32Array(slotsD);
    this.laneOf = new Uint8Array(slotsK);
    this.slot = new Float32Array(n * 4);
    this.promoted = new Int32Array(n).fill(-1);
    this.pSeed = new Float32Array(n);
    this.spX = new Float64Array(n);
    this.spZ = new Float64Array(n);
    this.gone = new Uint8Array(n);
    const geo = this.kit.car.clone();
    const attr = new THREE.InstancedBufferAttribute(this.slot, 4);
    attr.setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('aSlot', attr);
    const mesh = new THREE.InstancedMesh(geo, this.kit.jam, Math.max(1, n));
    mesh.count = n;
    for (let i = 0; i < n; i++) {
      const s = this.head - this.σ * this.d[i];
      tollPointAt(this.r, s, this.σ * this.latOf[this.laneOf[i]], _p);
      _v.set(_p.x - g.cx, _p.y + 0.02, _p.z - g.cz);
      _q.setFromAxisAngle(UP, Math.atan2(_p.tx * this.σ, _p.tz * this.σ));
      mesh.setMatrixAt(i, _m.compose(_v, _q, _s));
      const j = Math.round((this.d[i] - 8 - this.laneOf[i] * 3.3) / sp);
      this.slot[i * 4] = -this.d[i];
      this.slot[i * 4 + 1] = -j;
      this.slot[i * 4 + 2] = 0;
      this.slot[i * 4 + 3] = this.laneOf[i];
    }
    mesh.frustumCulled = false;
    mesh.castShadow = false;
    mesh.receiveShadow = true;
    mesh.name = 'tollgate.jam';
    mesh.userData.owner = 'tollgate';
    this.root.add(mesh);
    this.mesh = mesh;
    this.slotAttr = attr;
    // camera flashes (phones filming you)
    const fg = new THREE.BufferGeometry();
    this.flashAttr = new THREE.BufferAttribute(this.flashPos, 3);
    this.flashAttr.setUsage(THREE.DynamicDrawUsage);
    fg.setAttribute('position', this.flashAttr);
    fg.setDrawRange(0, 0);
    const pts = new THREE.Points(fg, this.kit.flash);
    pts.frustumCulled = false;
    pts.name = 'tollgate.flashes';
    pts.userData.owner = 'tollgate';
    this.root.add(pts);
    this.flash = pts;
    this.ctx.engine.scene.add(this.root);
    this.stats.dormant = n;
  }

  private traffic(): TrafficSystem | null {
    const t = this.ctx.features.traffic as unknown as TrafficSystem | undefined;
    return t?.net && t.sim ? t : null;
  }

  /** R04 lane of the outbound carriageway at station s, lane k (+ its progress), or null. */
  private laneAt(tr: TrafficSystem, s: number, k: number, out: { lane: Lane | null; p: number }): boolean {
    const net = tr.net;
    const key = `h:${this.g.key}`;
    let r: Road | null = net.roadByKey(key);
    if (!(r && r.alive && s >= r.sOff && s <= r.sOff + r.L)) {
      r = null;
      for (let i = 0; i < 24; i++) {
        const c = net.roadByKey(`${key}#${i}`);
        if (!c) {
          if (i > 0) break;
          continue;
        }
        if (c.alive && s >= c.sOff && s <= c.sOff + c.L) {
          r = c;
          break;
        }
      }
    }
    if (!r) return false;
    const lane = net.lane(r, this.σ, k);
    if (!lane) return false;
    const rel = s - r.sOff;
    out.lane = lane;
    out.p = this.σ > 0 ? rel : r.L - rel;
    return true;
  }

  /** CPU copy of the shader's creep: distance behind the head of slot i now. */
  private slotD(i: number): number {
    const U = JAM_U.uJam.value;
    const c = U.x * U.y + -this.d[i] * U.z;
    const cyc = Math.floor(c / 3);
    const f3 = c - cyc * 3;
    const k = Math.floor(f3), f = f3 - k;
    const t = Math.min(1, Math.max(0, f / 0.35));
    const g = t * t * (3 - 2 * t);
    return this.d[i] - ((k + g) / 3) * U.w;
  }

  private setHidden(i: number, on: boolean): void {
    const v = on ? 1 : 0;
    if (this.slot[i * 4 + 2] !== v) {
      this.slot[i * 4 + 2] = v;
      this.slotDirty = true;
    }
  }

  private readonly _la = { lane: null as Lane | null, p: 0 };

  update(dt: number, rdt: number, playerAbs: { x: number; z: number; speed: number; ok: boolean }, nearGate: number): void {
    const C = TOLLCFG;
    const tr = this.traffic();
    // player position along the jam (station by projection on the straight-ish local frame around the nearest slot)
    let pd = Infinity, pl = Infinity;
    if (playerAbs.ok) {
      const g = this.g;
      // project on the route: march from the head (coarse, 25 m) then refine
      let bestD = Infinity, bestS = this.head;
      for (let dd = -40; dd <= this.len + 40; dd += 25) {
        const s = this.head - this.σ * dd;
        tollPointAt(this.r, s, 0, _p);
        const ex = playerAbs.x - _p.x, ez = playerAbs.z - _p.z;
        const q = ex * ex + ez * ez;
        if (q < bestD) {
          bestD = q;
          bestS = s;
        }
      }
      tollPointAt(this.r, bestS, 0, _p);
      const ex = playerAbs.x - _p.x, ez = playerAbs.z - _p.z;
      const along = ex * _p.tx + ez * _p.tz;
      const s = bestS + along;
      pd = this.σ * (this.head - s);
      pl = this.σ * (ex * -_p.tz + ez * _p.tx);
      void g;
    }
    // promotion / demotion (4 Hz)
    this.scanT -= rdt;
    if (this.scanT <= 0 && tr && this.mesh) {
      this.scanT = 0.25;
      try {
        this.promote(tr, pd, pl, nearGate);
      } catch (err) {
        reportError('[tollgate] jam promotion failed', err);
      }
    }
    if (this.slotDirty && this.slotAttr) {
      this.slotAttr.needsUpdate = true;
      this.slotDirty = false;
    }
    // tankers + people near the gate
    this.tankerT -= rdt;
    if (this.tankerT <= 0 && tr) {
      this.tankerT = 0.5;
      try {
        this.tankerLife(tr, nearGate);
      } catch (err) {
        reportError('[tollgate] tankers failed', err);
      }
    }
    this.chain(dt, tr);
    this.crowdT -= rdt;
    if (this.crowdT <= 0) {
      this.crowdT = 2;
      this.crowd(pd);
    }
    // passing fast along the jam: phones up, flashes, horns
    const fast = playerAbs.ok && playerAbs.speed > 41 && pd > -50 && pd < this.len + 50 && Math.abs(pl) < 40;
    this.filmT -= rdt;
    if (fast && this.filmT <= 0) {
      this.filmT = 1.2;
      const o = this.ctx.origin.offset;
      _v.set(playerAbs.x - o.x, 0, playerAbs.z - o.z);
      try {
        this.ctx.npcs.film?.(_v, false, 4, 60, 0.6);
      } catch {
        /* people not ready */
      }
    }
    this.honkT -= rdt;
    if (playerAbs.ok && Math.abs(pl) < 30 && pd > 0 && pd < this.len && playerAbs.speed > 20 && this.honkT <= 0) {
      this.honkT = 2.5 + Math.random() * 2;
      const o = this.ctx.origin.offset;
      _evP.set(playerAbs.x - o.x, 1, playerAbs.z - o.z);
      this.ctx.events.emit('traffic.honk', { position: _evP, count: 6 + Math.floor(Math.random() * 8) });
    }
    this.flashes(rdt, fast, playerAbs);
  }

  private promote(tr: TrafficSystem, pd: number, pl: number, nearGate: number): void {
    const C = TOLLCFG, sim = tr.sim;
    const n = this.nSlots;
    const R = C.promoteR, R2 = C.unpromoteR;
    const near = this.on && Math.abs(pl) < 260 && pd > -R && pd < this.len + R;
    const headNear = this.on && nearGate < 1200;
    let budget = C.promotePerFrame * 4;
    let promoted = 0;
    for (let i = 0; i < n; i++) {
      const di = this.d[i];
      const want = (near && Math.abs(di - pd) < R) || (headNear && di < 420);
      const pi = this.promoted[i];
      if (pi >= 0) {
        const alive = (sim.flags[pi] & F_ALIVE) !== 0 && sim.seed[pi] === this.pSeed[i];
        const wrecked = alive && ((sim.flags[pi] & (F_WRECK | F_PHYS)) !== 0 || sim.crushed[pi] || sim.dmg[pi] >= 1);
        if (wrecked) {
          this.gone[i] = 1; // out of the jam for good (its slot stays empty)
          promoted++;
          continue;
        }
        if (!want && Math.abs(di - pd) > R2 && !(headNear && di < 520)) {
          if (alive) sim.remove(pi);
          this.promoted[i] = -1;
          if (!this.gone[i]) this.setHidden(i, false);
          continue;
        }
        if (!alive) {
          // despawned / removed by R04: refilled (or shown dormant again when you are away)
          this.promoted[i] = -1;
          if (!want) this.setHidden(i, false);
          continue;
        }
        // crawled on toward the booths: the slot is free again (a new car fills it: the queue keeps coming)
        if (alive) {
          const ex = sim.x[pi] - this.spX[i], ez = sim.z[pi] - this.spZ[i];
          if (ex * ex + ez * ez > 40 * 40) {
            sim.flags[pi] &= ~F_SCRIPTED;
            this.promoted[i] = -1;
            continue;
          }
        }
        promoted++;
        continue;
      }
      if (!this.on) {
        this.setHidden(i, true);
        continue;
      }
      if (this.gone[i]) {
        this.setHidden(i, true);
        continue;
      }
      if (!want) {
        this.setHidden(i, false);
        continue;
      }
      if (budget <= 0) continue;
      budget--;
      const d = this.slotD(i);
      const s = this.head - this.σ * d;
      if (!this.laneAt(tr, s, this.laneOf[i], this._la) || !this._la.lane) continue;
      const kind = this.kindFor(i);
      const ci = sim.spawnAt(this._la.lane, this._la.p, kindOf(kind).index, 0, 0.6);
      this.setHidden(i, true);
      if (ci >= 0) {
        this.promoted[i] = ci;
        this.pSeed[i] = sim.seed[ci];
        this.spX[i] = sim.x[ci];
        this.spZ[i] = sim.z[ci];
        sim.crawlT[ci] = 900;
        sim.flags[ci] |= F_SCRIPTED;
        promoted++;
      }
    }
    // R04 traffic stays out of the dormant stretches: it queues at the jam tail / the window edge (closures)
    let lo = Infinity, hi = -Infinity;
    if (near) {
      lo = Math.max(0, pd - R);
      hi = Math.min(this.len, pd + R);
    }
    if (headNear) {
      lo = Math.min(lo, 0);
      hi = Math.max(hi, 420);
    }
    this.applyClosures(tr, this.on, lo, hi);
    let hidden = 0;
    for (let i = 0; i < n; i++) hidden += this.slot[i * 4 + 2] > 0.5 ? 1 : 0;
    this.stats.dormant = n - hidden;
    this.stats.promoted = promoted;
  }

  /** Closed d-ranges of the jam lanes: [0, lo] and [hi, len] (no window: the whole jam); restores the lanes' own
   *  closures (bridge pieces) underneath. Rewritten only when the window moved by > 20 m. */
  private closedLo = NaN;
  private closedHi = NaN;
  private closedOn = false;
  private touched = new Map<Lane, number[]>();
  private applyClosures(tr: TrafficSystem, on: boolean, lo: number, hi: number): void {
    const win = lo <= hi;
    if (on === this.closedOn && (!on || (win ? Math.abs(lo - this.closedLo) < 20 && Math.abs(hi - this.closedHi) < 20 : this.closedLo !== this.closedLo))) return;
    this.closedOn = on;
    this.closedLo = win ? lo : NaN;
    this.closedHi = win ? hi : NaN;
    // back to the lanes' own closures
    for (const [lane, base] of this.touched) lane.closures = base;
    this.touched.clear();
    if (!on) return;
    const ranges: number[] = win ? [0, lo, hi, this.len + 6] : [0, this.len + 6];
    const net = tr.net, key = `h:${this.g.key}`;
    const roads: Road[] = [];
    const plain = net.roadByKey(key);
    if (plain?.alive) roads.push(plain);
    for (let i = 0; i < 24; i++) {
      const c = net.roadByKey(`${key}#${i}`);
      if (!c) {
        if (i > 0) break;
        continue;
      }
      if (c.alive) roads.push(c);
    }
    for (const r of roads) {
      for (let k = 0; k < this.g.K; k++) {
        const lane = net.lane(r, this.σ, k);
        if (!lane) continue;
        const add: number[] = [];
        for (let q = 0; q + 1 < ranges.length; q += 2) {
          const d0 = ranges[q], d1 = ranges[q + 1];
          if (d1 - d0 < 1) continue;
          // stations of the range, then lane progress on this piece
          const sa = this.head - this.σ * d0, sb = this.head - this.σ * d1;
          const s0 = Math.max(r.sOff, Math.min(sa, sb)), s1 = Math.min(r.sOff + r.L, Math.max(sa, sb));
          if (s1 - s0 < 1) continue;
          const p0 = this.σ > 0 ? s0 - r.sOff : r.L - (s1 - r.sOff);
          const p1 = this.σ > 0 ? s1 - r.sOff : r.L - (s0 - r.sOff);
          add.push(Math.max(0, p0), Math.min(r.L, p1));
        }
        if (!add.length) continue;
        const base = lane.closures;
        this.touched.set(lane, base);
        const all = base.concat(add);
        // sorted, merged
        const idx: number[] = [];
        for (let q = 0; q < all.length; q += 2) idx.push(q);
        idx.sort((a, b) => all[a] - all[b]);
        const out: number[] = [];
        for (const q of idx) {
          const a = all[q], b = all[q + 1];
          if (out.length && a <= out[out.length - 1] + 0.5) out[out.length - 1] = Math.max(out[out.length - 1], b);
          else out.push(a, b);
        }
        lane.closures = out;
      }
    }
  }

  private kindFor(i: number): KindId {
    // a coach of tourists every ~90 slots in the middle lane, else the family cars of the holiday
    if (this.laneOf[i] === 1 && i % 90 === 37) return 'bus';
    const h = Math.abs(Math.sin(i * 12.9898) * 43758.5453) % 1;
    return h < 0.4 ? 'hatch' : h < 0.65 ? 'suv' : h < 0.82 ? 'van' : h < 0.93 ? 'coupe' : 'taxi';
  }

  /** The tanker queue in the outermost booth lane: spawned when you are near the gate, removed (intact) when far. */
  private tankerLife(tr: TrafficSystem, nearGate: number): void {
    const C = TOLLCFG, sim = tr.sim;
    const want = this.on && nearGate < 1500;
    if (want && !this.tankers.length) {
      const road = tr.net.roadByKey(`toll:${this.g.id}.${this.σ > 0 ? 0 : 1}.${TOLL.booths - 1}`);
      const lane = road?.lanes[0];
      if (!lane || !road.alive) return;
      const pArm = Math.abs(this.g.bc + this.σ * 4 - (this.σ > 0 ? this.g.s0 : this.g.s1));
      const kd = kindOf('tanker');
      for (let t = 0; t < C.tankers; t++) {
        const p = pArm - 8 - kd.len / 2 - t * Math.max(kd.len + 2, C.tankerGap);
        if (p < 10) break;
        const i = sim.spawnAt(lane, p, kd.index, 0, 0);
        if (i < 0) continue;
        sim.flags[i] |= F_SCRIPTED | (t === 0 ? F_HAZARD : 0);
        sim.crawlT[i] = 900;
        this.tankers.push({ i, seed: sim.seed[i], cooking: false, counted: false });
      }
      this.stats.tankers = this.tankers.length;
      return;
    }
    let alive = 0;
    for (const t of this.tankers) {
      const ok = (sim.flags[t.i] & F_ALIVE) !== 0 && sim.seed[t.i] === t.seed;
      if (ok && sim.dmg[t.i] < 5) alive++;
      if (!t.counted && (!ok || sim.dmg[t.i] >= 5) && t.cooking) {
        t.counted = true;
        this.stats.tankersGone++;
        const o = this.ctx.origin.offset;
        if (ok) _evP.set(sim.x[t.i] - o.x, sim.y[t.i] + 2, sim.z[t.i] - o.z);
        else _evP.copy(this.root.position);
        this.hooks.count('tanker', 1, _evP);
      }
    }
    this.stats.tankers = alive;
    if (!want && nearGate > 3000 && this.tankers.length) {
      for (const t of this.tankers) {
        const ok = (sim.flags[t.i] & F_ALIVE) !== 0 && sim.seed[t.i] === t.seed;
        if (ok && !(sim.flags[t.i] & (F_WRECK | F_PHYS)) && sim.dmg[t.i] < 0.5) sim.remove(t.i);
      }
      this.tankers.length = 0;
    }
  }

  /** `toll tankers`: the first tanker of the queue starts to cook off (the rest follow by themselves). */
  lightTankers(): number {
    const tr = this.traffic();
    if (!tr) return 0;
    for (const t of this.tankers) {
      if (t.cooking) continue;
      if (tr.cookOff(t.i, 2.2)) {
        t.cooking = true;
        return this.tankers.length;
      }
    }
    return 0;
  }

  private onBlast(pos: THREE.Vector3, radius: number): void {
    const tr = this.traffic();
    if (!tr || !this.tankers.length) return;
    const sim = tr.sim, o = this.ctx.origin.offset, C = TOLLCFG;
    const ax = pos.x + o.x, az = pos.z + o.z;
    const R = C.chainR + Math.min(20, (radius || 6) * 0.3);
    for (const t of this.tankers) {
      if (t.cooking) continue;
      const ok = (sim.flags[t.i] & F_ALIVE) !== 0 && sim.seed[t.i] === t.seed;
      if (!ok) continue;
      const dx = sim.x[t.i] - ax, dz = sim.z[t.i] - az;
      if (dx * dx + dz * dz > R * R) continue;
      t.cooking = true;
      this.pendingChain.push({ i: t.i, seed: t.seed, t: 0.15 });
      // the burning fuel runs under it
      try {
        for (let k = 0; k < 3; k++) {
          const u = (k + 1) / 4;
          _fire.set(pos.x + (sim.x[t.i] - ax) * u, sim.y[t.i] + 0.1, pos.z + (sim.z[t.i] - az) * u);
          this.ctx.fx.fuelFire?.({ position: _fire, size: 3 + Math.random() * 2, duration: 14 + Math.random() * 8, onWater: false });
        }
      } catch {
        /* fx */
      }
    }
  }

  private chain(dt: number, tr: TrafficSystem | null): void {
    if (!this.pendingChain.length || !tr) return;
    const C = TOLLCFG;
    for (let k = this.pendingChain.length - 1; k >= 0; k--) {
      const c = this.pendingChain[k];
      c.t -= dt;
      if (c.t > 0) continue;
      this.pendingChain.splice(k, 1);
      if (tr.sim.seed[c.i] === c.seed) tr.cookOff(c.i, C.chainMin + Math.random() * (C.chainMax - C.chainMin));
    }
  }

  /** People out of their cars on the shoulder and between the lanes near you (C04 crowd area, LOCAL polygon). */
  private crowd(pd: number): void {
    const npcs = this.ctx.npcs;
    if (!npcs.addCrowdArea || !npcs.removeCrowdArea) return;
    const want = this.on && pd > -200 && pd < this.len + 200;
    if (!want) {
      if (this.crowdId >= 0) npcs.removeCrowdArea(this.crowdId);
      this.crowdId = -1;
      return;
    }
    if (this.crowdId >= 0 && Math.abs(pd - this.crowdD) < 220) return;
    if (this.crowdId >= 0) npcs.removeCrowdArea(this.crowdId);
    this.crowdId = -1;
    this.crowdD = pd;
    const g = this.g, o = this.ctx.origin.offset;
    const a0 = laneStart(this.r.cls) + g.K * laneWOf(this.r.cls) + 0.3, a1 = a0 + outerOf(this.r.cls) + 1.5;
    const d0 = Math.max(10, pd - 260), d1 = Math.min(this.len, pd + 260);
    if (d1 - d0 < 40) return;
    const pts: number[] = [];
    for (const [l, fwd] of [[a0, true], [a1, false]] as const) {
      for (let k = 0; k <= 10; k++) {
        const d = fwd ? d0 + ((d1 - d0) * k) / 10 : d1 - ((d1 - d0) * k) / 10;
        tollPointAt(this.r, this.head - this.σ * d, this.σ * l, _p);
        pts.push(_p.x - o.x, _p.z - o.z);
      }
    }
    try {
      tollPointAt(this.r, this.head - this.σ * pd, 0, _p);
      this.crowdId = npcs.addCrowdArea({ shape: { kind: 'polygon', points: pts }, density: TOLLCFG.peopleDensity * 6, kind: 'street', facing: { x: _p.x - o.x, z: _p.z - o.z } });
      this.stats.people = 1;
    } catch (err) {
      reportError('[tollgate] crowd failed', err);
      this.crowdId = -2;
    }
  }

  private flashes(rdt: number, fast: boolean, pl: { x: number; z: number }): void {
    if (!this.flash || !this.flashAttr) return;
    let live = 0;
    for (let k = 0; k < FLASHES; k++) {
      if (this.flashLife[k] > 0) {
        this.flashLife[k] -= rdt;
        if (this.flashLife[k] <= 0) this.flashPos[k * 3 + 1] = -1e5;
        else live++;
      }
    }
    this.flashT -= rdt;
    if (fast && this.flashT <= 0) {
      this.flashT = 0.07 + Math.random() * 0.12;
      const k = this.flashN++ % FLASHES;
      const g = this.g;
      // a phone on the shoulder or between the lanes, a little ahead of you
      const lx = (Math.random() - 0.5) * 40, lz = (Math.random() - 0.5) * 40;
      tollPointAt(this.r, this.head, 0, _p);
      this.flashPos[k * 3] = pl.x + lx - g.cx;
      this.flashPos[k * 3 + 1] = _p.y + 1.5 + Math.random() * 0.4;
      this.flashPos[k * 3 + 2] = pl.z + lz - g.cz;
      this.flashLife[k] = 0.1;
      live++;
    }
    this.flash.geometry.setDrawRange(0, live > 0 ? FLASHES : 0);
    if (live > 0) this.flashAttr.needsUpdate = true;
  }

  /** `toll jam clear` / `fill`. */
  setOn(on: boolean): void {
    this.on = on;
    const tr0 = this.traffic();
    if (tr0) this.applyClosures(tr0, on, Infinity, -Infinity);
    if (on) this.gone.fill(0);
    else {
      const tr = this.traffic();
      if (tr) {
        const sim = tr.sim;
        for (let i = 0; i < this.nSlots; i++) {
          const pi = this.promoted[i];
          if (pi >= 0 && sim.seed[pi] === this.pSeed[i] && sim.flags[pi] & F_ALIVE && !(sim.flags[pi] & (F_WRECK | F_PHYS))) sim.remove(pi);
          this.promoted[i] = -1;
        }
      }
    }
    for (let i = 0; i < this.nSlots; i++) this.setHidden(i, !on);
    this.scanT = 0;
    this.tankerT = 0;
  }

  /** Reset (toll reset): every slot back, tankers re-queued. */
  reset(): void {
    this.gone.fill(0);
    const tr = this.traffic();
    if (tr) {
      const sim = tr.sim;
      for (const t of this.tankers) if (sim.seed[t.i] === t.seed && sim.flags[t.i] & F_ALIVE) sim.remove(t.i);
    }
    this.tankers.length = 0;
    this.pendingChain.length = 0;
    this.stats.tankersGone = 0;
    this.setOn(true);
  }

  /** Station + lateral of a point of the jam (for places): distance behind the head, lateral. */
  pointAt(d: number, l: number, out: TollPt): TollPt {
    return tollPointAt(this.r, this.head - this.σ * d, this.σ * l, out);
  }

  get length(): number {
    return this.len;
  }

  dispose(): void {
    for (const f of this.offs) f();
    this.offs.length = 0;
    const tr = this.traffic();
    if (tr) {
      const sim = tr.sim;
      for (let i = 0; i < this.nSlots; i++) {
        const pi = this.promoted[i];
        if (pi >= 0 && sim.seed[pi] === this.pSeed[i] && sim.flags[pi] & F_ALIVE && !(sim.flags[pi] & (F_WRECK | F_PHYS))) sim.remove(pi);
      }
      for (const t of this.tankers) if (sim.seed[t.i] === t.seed && sim.flags[t.i] & F_ALIVE && !(sim.flags[t.i] & (F_WRECK | F_PHYS)) && sim.dmg[t.i] < 0.5) sim.remove(t.i);
    }
    this.tankers.length = 0;
    for (const [lane, base] of this.touched) lane.closures = base;
    this.touched.clear();
    if (this.crowdId >= 0) this.ctx.npcs.removeCrowdArea?.(this.crowdId);
    this.crowdId = -1;
    this.root.removeFromParent();
    this.mesh?.geometry.dispose();
    this.mesh?.dispose();
    this.flash?.geometry.dispose();
  }
}
