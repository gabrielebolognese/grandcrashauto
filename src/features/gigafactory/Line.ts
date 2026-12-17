import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { F_NOWHEELS, type DefBatch } from '../fleet/render/FleetRenderer';
import { PART } from '../fleet/types';
import { GIGA } from './config';
import { ovalAt, ovalLength, stationU } from './layout';
import type { Plant } from './Plant';

const _p = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _m = new THREE.Matrix4();
const _s = new THREE.Vector3(1, 1, 1);
const _c = new THREE.Color();
const _o = { u: 0, v: 0, yaw: 0 };
const UP = new THREE.Vector3(0, 1, 0);
const RAW = 0xb9bec4;
const PRIMER = 0x8f949a;
const STRIP_HIDE = (1 << PART.hood) | (1 << PART.trunk) | (1 << PART.doorL) | (1 << PART.doorR) | (1 << PART.doorL2) | (1 << PART.doorR2) | (1 << PART.bumperF) | (1 << PART.bumperR);
const DOOR_HIDE = (1 << PART.doorL) | (1 << PART.doorR) | (1 << PART.doorL2) | (1 << PART.doorR2);

/** A body hanging on line A (no physics). gen = its serial number (def + booth + colour from it). */
interface Body {
  slot: number;
  def: number;
  gen: number;
  booth: number;
}

/** A finished car on its delivery run: lift → roof-track lap → exit ramp → silo door (a path in the site frame). */
interface Runner {
  slot: number;
  def: number;
  s: number;
  color: number;
}

/** One car on the silo shelves (instanced) or a tumbler (poured out, flying as a visual until it settles). */
export interface SiloCar {
  slot: number;
  def: number;
  /** Paint (hex). */
  color: number;
  level: number;
  j: number;
  /** 0 shelf, 1 sliding / falling inside, 2 tumbling out (ballistic), 3 resting (static), 4 gone (a live fleet car took it). */
  st: number;
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  rx: number;
  ry: number;
  rz: number;
  wx: number;
  wy: number;
  wz: number;
  floor: number;
}

/** Per-plant line state (bodies, runners, the silo's shelves, yard cars). */
export class LineState {
  phase = 0;
  speed: number = GIGA.lineSpeed;
  bodies: Body[] = [];
  runners: Runner[] = [];
  silo: SiloCar[] = [];
  siloAngle = 0;
  yard: { slot: number; def: number }[] = [];
  /** The delivery path (site frame u, y, v) and its cumulative lengths. */
  path: Float32Array = new Float32Array(0);
  pathS: Float32Array = new Float32Array(0);
  pathLen = 0;
  gen = 0;
  rollOffs = 0;
  siloPlaced = false;
  /** Roll-off callback (haywire: the body flies off the end as a real car). Return true = consumed. */
  onEnd: ((p: Plant, def: string, color: number, x: number, y: number, z: number, yaw: number) => boolean) | null = null;
}

/**
 * T6-N09 · The production line of every built plant: N bodies hanging from line A's carriers (fleet instances, 3
 * defs = 3 batches), going from raw steel (doors and lids off) → primer (welded) → the booth's colour → wheels; one
 * rolls off every stationS / lineSpeed s, rides the lift onto the roof track, laps it and drives down into the silo
 * (80 cars on rotating shelves). Nothing here is physics.
 */
export class Line {
  private readonly st = new Map<Plant, LineState>();

  constructor(private ctx: GameContext) {}

  state(p: Plant): LineState | undefined {
    return this.st.get(p);
  }

  private batch(def: string): DefBatch | null {
    const f = this.ctx.fleet;
    if (!f) return null;
    try {
      return f.batch(def) as unknown as DefBatch;
    } catch {
      return null;
    }
  }

  siteBuilt(p: Plant): void {
    const L = p.layout;
    const S = new LineState();
    this.st.set(p, S);
    S.phase = (p.seed % 997) * 0.37;
    // bodies (one per station)
    for (let k = 0; k < L.N; k++) {
      const gen = S.gen++;
      const def = gen % L.lineDefs.length;
      const b = this.batch(L.lineDefs[def]);
      const slot = b ? b.add(_m.identity(), _c.setHex(RAW), gen * 0.37) : -1;
      S.bodies.push({ slot, def, gen, booth: gen % Math.max(1, L.booths.length) });
    }
    this.buildPath(p, S);
    // silo shelves (full at the start)
    if (L.silo) {
      const n = Math.min(GIGA.siloCars, L.silo.levels * L.silo.perLevel);
      for (let k = 0; k < n; k++) this.addSiloCar(p, S, k % L.lineDefs.length, Math.floor(k / L.silo.perLevel), k % L.silo.perLevel, L.palette[(k * 7) % L.palette.length]);
    }
    // cars waiting on the carrier trucks
    for (const t of L.yard.trucks) {
      for (let k = 0; k < 2; k++) {
        const def = (t.u + k) % L.lineDefs.length | 0;
        const b = this.batch(L.lineDefs[def]);
        if (!b) continue;
        p.toWorld(t.u, k ? 3.45 : 1.25, t.v + (k ? 3 : 4), _p);
        _q.setFromAxisAngle(UP, p.worldYaw(Math.PI / 2) + Math.PI);
        _m.compose(_p, _q, _s);
        const slot = b.add(_m, _c.set(L.palette[(k * 3 + (t.u | 0)) % L.palette.length]), k);
        S.yard.push({ slot, def });
      }
    }
    this.draw(p, S, true);
  }

  addSiloCar(p: Plant, S: LineState, def: number, level: number, j: number, color: string): void {
    const b = this.batch(p.layout.lineDefs[def]);
    if (!b) return;
    S.siloPlaced = false;
    const slot = b.add(_m.identity(), _c.set(color), level * 0.3 + j);
    S.silo.push({ slot, def, color: _c.set(color).getHex(), level, j, st: 0, x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0, rx: 0, ry: 0, rz: 0, wx: 0, wy: 0, wz: 0, floor: 0 });
  }

  siteGone(p: Plant): void {
    const S = this.st.get(p);
    if (!S) return;
    const L = p.layout;
    for (const b of S.bodies) this.batch(L.lineDefs[b.def])?.remove(b.slot);
    for (const r of S.runners) this.batch(L.lineDefs[r.def])?.remove(r.slot);
    for (const c of S.silo) if (c.st !== 4) this.batch(L.lineDefs[c.def])?.remove(c.slot);
    for (const y of S.yard) this.batch(L.lineDefs[y.def])?.remove(y.slot);
    this.st.delete(p);
  }

  /** Delivery path: lift top → onto the deck → one lap → the exit plateau → down the ramp → the silo door. */
  private buildPath(p: Plant, S: LineState): void {
    const L = p.layout;
    const D = L.deck;
    const pts: number[] = [];
    const add = (u: number, y: number, v: number) => pts.push(u, y, v);
    const v0 = L.lineV[0];
    add(L.lift.u, D.h, v0);
    add(D.u0 + 4, D.h, v0);
    // join the oval at the start of its first straight
    const per = ovalLength(L);
    const n = 40;
    for (let i = 0; i <= n; i++) {
      ovalAt(L, (i * per) / n, _o);
      add(_o.u, D.h, _o.v);
    }
    // off the oval toward the exit plateau
    ovalAt(L, D.straight + Math.PI * D.r * 0.5, _o);
    add(_o.u, D.h, _o.v);
    const X = L.exit;
    add(X.u1 - X.plateau / 2, D.h, (X.v0 + X.v1) / 2);
    add(X.u1 - X.plateau - 1, D.h, (X.v0 + X.v1) / 2);
    add(X.u0, 0, (X.v0 + X.v1) / 2);
    if (L.silo) {
      add(X.u0 + 6, 0, X.v1 + 8);
      add(L.silo.u, 0, L.silo.v - L.silo.r - 3);
      add(L.silo.u, 0, L.silo.v - L.silo.r + 1);
    } else add(X.u0 - 20, 0, (X.v0 + X.v1) / 2);
    S.path = new Float32Array(pts);
    const m = pts.length / 3;
    S.pathS = new Float32Array(m);
    let acc = 0;
    for (let i = 1; i < m; i++) {
      const du = pts[i * 3] - pts[i * 3 - 3], dy = pts[i * 3 + 1] - pts[i * 3 - 2], dv = pts[i * 3 + 2] - pts[i * 3 - 1];
      acc += Math.sqrt(du * du + dy * dy + dv * dv);
      S.pathS[i] = acc;
    }
    S.pathLen = acc;
  }

  /** Path point at arc length s (site frame) into _o-like out + y; returns the heading. */
  private pathAt(S: LineState, s: number, out: { u: number; v: number; yaw: number }): number {
    const P = S.path, A = S.pathS;
    const m = A.length;
    let i = 1;
    while (i < m - 1 && A[i] < s) i++;
    const s0 = A[i - 1], s1 = A[i];
    const t = s1 > s0 ? Math.min(1, Math.max(0, (s - s0) / (s1 - s0))) : 1;
    const a = (i - 1) * 3, b = i * 3;
    out.u = P[a] + (P[b] - P[a]) * t;
    out.v = P[a + 2] + (P[b + 2] - P[a + 2]) * t;
    out.yaw = Math.atan2(P[b + 2] - P[a + 2], P[b] - P[a]);
    return P[a + 1] + (P[b + 1] - P[a + 1]) * t;
  }

  update(p: Plant, dt: number, animate: boolean): void {
    const S = this.st.get(p);
    if (!S) return;
    const L = p.layout;
    const len = L.N * L.S;
    const prev = S.phase;
    S.phase += S.speed * dt;
    // a body rolled off the end: a new one starts at station 0, the old one goes on its delivery run
    const ends = Math.floor(S.phase / L.S) - Math.floor(prev / L.S);
    for (let e = 0; e < ends; e++) {
      // the body now at the end is the one whose s just wrapped: rotate the list
      const b = S.bodies.pop();
      if (!b) break;
      this.rollOff(p, S, b);
      const gen = S.gen++;
      b.gen = gen;
      b.booth = gen % Math.max(1, L.booths.length);
      const old = b.def;
      b.def = gen % L.lineDefs.length;
      if (old !== b.def || b.slot < 0) {
        this.batch(L.lineDefs[old])?.remove(b.slot);
        b.slot = this.batch(L.lineDefs[b.def])?.add(_m.identity(), _c.setHex(RAW), gen * 0.37) ?? -1;
      }
      S.bodies.unshift(b);
    }
    // runners on their way to the silo
    for (let i = S.runners.length - 1; i >= 0; i--) {
      const r = S.runners[i];
      r.s += dt * (r.s < 8 ? 2.5 : 13);
      if (r.s >= S.pathLen) {
        this.batch(L.lineDefs[r.def])?.remove(r.slot);
        S.runners.splice(i, 1);
        this.toSilo(p, S, r.def, r.color);
      }
    }
    if (L.silo) S.siloAngle += dt * 0.12;
    if (animate || ends > 0) this.draw(p, S, false);
    if (S.silo.length) this.siloStep(p, S, dt);
  }

  private rollOff(p: Plant, S: LineState, b: Body): void {
    const L = p.layout;
    S.rollOffs++;
    const color = L.booths.length ? L.booths[b.booth].color : RAW;
    if (S.onEnd) {
      p.toWorld(L.lineU1, L.hangY, L.lineV[0], _p);
      if (S.onEnd(p, L.lineDefs[b.def], color, _p.x, _p.y, _p.z, p.worldYaw(0))) return;
    }
    if (S.runners.length >= 4 || S.pathLen <= 0 || p.dist > GIGA.animR) {
      // nobody watching: straight onto a shelf
      if (p.dist > GIGA.animR) this.toSilo(p, S, b.def, color);
      return;
    }
    const slot = this.batch(L.lineDefs[b.def])?.add(_m.identity(), _c.setHex(color), b.gen) ?? -1;
    if (slot >= 0) S.runners.push({ slot, def: b.def, s: 0, color });
  }

  /** A finished car arrives at the silo door: onto the first free shelf spot (full = it goes to a dealer). */
  private toSilo(p: Plant, S: LineState, def: number, color: number): void {
    const L = p.layout;
    if (!L.silo || p.siloGone) return;
    const cap = Math.min(GIGA.siloCars, L.silo.levels * L.silo.perLevel);
    let shelf = 0;
    for (const c of S.silo) if (c.st === 0) shelf++;
    if (shelf >= cap) return;
    for (let level = 0; level < L.silo.levels; level++) {
      for (let j = 0; j < L.silo.perLevel; j++) {
        if (S.silo.some((c) => c.st === 0 && c.level === level && c.j === j)) continue;
        this.addSiloCar(p, S, def, level, j, '#' + _c.setHex(color).getHexString());
        return;
      }
    }
  }

  /** Write the line bodies, hangers, runners (and the silo shelves). */
  draw(p: Plant, S: LineState, all: boolean): void {
    const L = p.layout;
    const len = L.N * L.S;
    const hang = p.hangers;
    const kinds = L.kinds;
    const qy = p.worldYaw(0);
    _q.setFromAxisAngle(UP, qy);
    for (let k = 0; k < S.bodies.length; k++) {
      const b = S.bodies[k];
      const s = (((S.phase % L.S) + k * L.S) % len + len) % len;
      const u = L.lineU0 + s;
      const i = Math.min(L.N - 1, Math.floor(s / L.S));
      const kind = kinds[i];
      const batch = this.batch(L.lineDefs[b.def]);
      // a little sway on the hook
      const sway = Math.sin(S.phase * 0.9 + k) * 0.03;
      if (batch && b.slot >= 0) {
        p.toWorld(u, L.hangY, L.lineV[0], _p);
        _q2.setFromAxisAngle(UP, qy).multiply(_qr.setFromAxisAngle(_fx, sway));
        batch.setPose(b.slot, _p.x, _p.y, _p.z, _q2.x, _q2.y, _q2.z, _q2.w, 1);
        // look by stage
        const paintedBy = L.booths.length ? L.booths[b.booth] : null;
        const painted = paintedBy ? i > paintedBy.station || (i === paintedBy.station && s - i * L.S > L.S * 0.5) : true;
        let col = RAW;
        if (kind === 'weld' || kind === 'paint' || i >= 6) col = PRIMER;
        if (painted && paintedBy && (kind === 'paint' || kind === 'wheels' || kind === 'swap' || kind === 'test' || kind === 'lift')) col = paintedBy.color;
        batch.setColor(b.slot, _c.setHex(col));
        batch.setHide(b.slot, kind === 'hook' ? STRIP_HIDE : kind === 'strip' ? DOOR_HIDE : 0);
        const wheels = kind === 'wheels' ? s - i * L.S > L.S * 0.4 : kind === 'swap' || kind === 'test' || kind === 'lift';
        if (wheels) batch.flags[b.slot] &= ~F_NOWHEELS;
        else batch.flags[b.slot] |= F_NOWHEELS;
      }
      if (hang) {
        _m.compose(_hp.set(u, L.hangY + 1.6, L.lineV[0]), _hq.setFromAxisAngle(_fx, sway), _s);
        hang.setMatrixAt(k, _m);
      }
    }
    if (hang) {
      hang.count = S.bodies.length;
      hang.instanceMatrix.needsUpdate = true;
    }
    for (const r of S.runners) {
      const batch = this.batch(L.lineDefs[r.def]);
      if (!batch) continue;
      let y: number;
      if (r.s < 8) {
        // still on the lift (rising)
        const k = r.s / 8;
        _o.u = L.lift.u;
        _o.v = L.lineV[0];
        _o.yaw = 0;
        y = L.deck.h * k;
      } else y = this.pathAt(S, r.s - 8, _o);
      p.toWorld(_o.u, y, _o.v, _p);
      _q2.setFromAxisAngle(UP, p.worldYaw(_o.yaw));
      batch.setPose(r.slot, _p.x, _p.y, _p.z, _q2.x, _q2.y, _q2.z, _q2.w, 1);
    }
    // the lifts (line A follows the newest runner on the lift; line B rests at the bottom unless the ride uses it)
    let liftY = 0;
    for (const r of S.runners) if (r.s < 8) liftY = Math.max(liftY, (L.deck.h * r.s) / 8);
    p.part(35, L.lift.u, liftY + 0.15, L.lineV[0], 8, 0.3, 6.8, 0, 0, 0, 0xff8a2a);
    if (all) p.part(36, L.lift.u, 0.15, L.lineV[1], 8, 0.3, 6.8, 0, 0, 0, 0xff8a2a);
  }

  /** Shelves rotate; tumblers fly; resting cars stay put. */
  private siloStep(p: Plant, S: LineState, dt: number): void {
    const L = p.layout;
    const sl = L.silo;
    if (!sl) return;
    const near = p.dist < GIGA.animR || !S.siloPlaced;
    S.siloPlaced = true;
    const step = (sl.h - 3) / sl.levels;
    for (const c of S.silo) {
      if (c.st === 4 || c.st === 3) continue;
      const batch = this.batch(L.lineDefs[c.def]);
      if (!batch || c.slot < 0) continue;
      if (c.st === 0) {
        if (!near) continue;
        const a = S.siloAngle * (c.level % 2 ? -1 : 1) + (c.j * Math.PI * 2) / sl.perLevel + c.level * 0.37;
        const r = sl.r * 0.58;
        _lp.set(Math.cos(a) * r, 1.2 + 1.4 + c.level * step + 0.02, Math.sin(a) * r);
        // tangent heading in the silo frame (cars face along the shelf)
        _lq.setFromAxisAngle(UP, -a);
        this.siloWorld(p, _lp, _lq);
        batch.setPose(c.slot, _p.x, _p.y, _p.z, _q2.x, _q2.y, _q2.z, _q2.w, 1);
      } else {
        // tumbling (1 = inside the tube, 2 = poured out): ballistic in LOCAL world
        c.vy -= 9.81 * dt;
        c.x += c.vx * dt;
        c.y += c.vy * dt;
        c.z += c.vz * dt;
        c.rx += c.wx * dt;
        c.ry += c.wy * dt;
        c.rz += c.wz * dt;
        if (c.y <= c.floor) {
          c.y = c.floor;
          if (Math.abs(c.vy) > 4 && c.st === 2) {
            // bounce once, lose most of it, land on a side or the roof
            c.vy = -c.vy * 0.25;
            c.vx *= 0.5;
            c.vz *= 0.5;
            c.wx *= 0.4;
            c.wz *= 0.4;
          } else {
            c.st = 3;
            c.vx = c.vy = c.vz = 0;
            // settle on a face: snap roll / pitch to the nearest quarter turn
            c.rx = Math.round(c.rx / (Math.PI / 2)) * (Math.PI / 2);
            c.rz = Math.round(c.rz / (Math.PI / 2)) * (Math.PI / 2);
          }
        }
        _e.set(c.rx, c.ry, c.rz, 'YXZ');
        _q2.setFromEuler(_e);
        batch.setPose(c.slot, c.x, c.y, c.z, _q2.x, _q2.y, _q2.z, _q2.w, 1);
      }
    }
  }

  /** Silo-local point (around the core, base at y 0) + rotation → LOCAL world into _p / _q2 (with the lean). */
  siloWorld(p: Plant, lp: THREE.Vector3, lq: THREE.Quaternion): void {
    const sl = p.layout.silo!;
    const lean = p.siloRoot?.quaternion ?? _qi;
    _v.copy(lp).applyQuaternion(lean);
    p.toWorld(sl.u + _v.x, _v.y, sl.v + _v.z, _p);
    _q2.setFromAxisAngle(UP, p.yaw).multiply(lean).multiply(lq);
  }

  /** Every shelf car's current world pose → a tumbler (st 2) with an outward kick (pour) or inside fall (slide). */
  release(p: Plant, c: SiloCar, mode: 'slide' | 'pour', dirX: number, dirZ: number): void {
    const S = this.st.get(p);
    const sl = p.layout.silo;
    if (!S || !sl || c.st !== 0) return;
    const step = (sl.h - 3) / sl.levels;
    const a = S.siloAngle * (c.level % 2 ? -1 : 1) + (c.j * Math.PI * 2) / sl.perLevel + c.level * 0.37;
    const r = sl.r * 0.58;
    _lp.set(Math.cos(a) * r, 1.2 + 1.4 + c.level * step, Math.sin(a) * r);
    _lq.setFromAxisAngle(UP, -a);
    this.siloWorld(p, _lp, _lq);
    c.x = _p.x;
    c.y = _p.y;
    c.z = _p.z;
    _e.setFromQuaternion(_q2, 'YXZ');
    c.rx = _e.x;
    c.ry = _e.y;
    c.rz = _e.z;
    c.floor = p.y + 1.25;
    if (mode === 'slide') {
      c.st = 1;
      c.vx = (Math.random() - 0.5) * 2;
      c.vz = (Math.random() - 0.5) * 2;
      c.vy = 0;
      c.wx = (Math.random() - 0.5) * 3;
      c.wy = (Math.random() - 0.5) * 2;
      c.wz = (Math.random() - 0.5) * 3;
      c.floor = p.y + 1.25 + 0.6 * Math.random();
    } else {
      c.st = 2;
      const k = 6 + Math.random() * 10 + c.level * 0.5;
      c.vx = dirX * k + (Math.random() - 0.5) * 6;
      c.vz = dirZ * k + (Math.random() - 0.5) * 6;
      c.vy = 2 + Math.random() * 5;
      c.wx = (Math.random() - 0.5) * 5;
      c.wy = (Math.random() - 0.5) * 3;
      c.wz = (Math.random() - 0.5) * 5;
      c.floor = p.y + 0.02;
    }
  }

  /** A shelf car leaves as a live fleet car (the caller spawned it): drop the instance. */
  take(p: Plant, c: SiloCar): void {
    const L = p.layout;
    this.batch(L.lineDefs[c.def])?.remove(c.slot);
    c.slot = -1;
    c.st = 4;
  }

  /** Restore: refill the silo, clear tumblers, reset speed. */
  restore(p: Plant): void {
    const S = this.st.get(p);
    if (!S) return;
    this.siteGone(p);
    this.siteBuilt(p);
  }

  colorOf(_p: Plant, c: SiloCar): number | null {
    return c.color;
  }

  /** Floating origin: tumblers / resting silo cars keep LOCAL world positions. */
  originShift(dx: number, dz: number): void {
    for (const S of this.st.values()) {
      for (const c of S.silo) {
        if (c.st === 0 || c.st === 4) continue;
        c.x -= dx;
        c.z -= dz;
      }
    }
  }

  siloCount(p: Plant): number {
    const S = this.st.get(p);
    if (!S) return 0;
    let n = 0;
    for (const c of S.silo) if (c.st === 0) n++;
    return n;
  }

  /** Line A body nearest site u (for the arms' weld targets): its u (site frame) or NaN. */
  bodyNear(p: Plant, u: number): number {
    const S = this.st.get(p);
    if (!S) return NaN;
    const L = p.layout;
    const len = L.N * L.S;
    let best = NaN, bd = Infinity;
    for (let k = 0; k < S.bodies.length; k++) {
      const s = (((S.phase % L.S) + k * L.S) % len + len) % len;
      const bu = L.lineU0 + s;
      const d = Math.abs(bu - u);
      if (d < bd) {
        bd = d;
        best = bu;
      }
    }
    return best;
  }

  /** Haywire: take the body nearest site u off its hook (returns def / colour / LOCAL pose) and hide it. */
  unhook(p: Plant, u: number): { def: string; color: number; x: number; y: number; z: number; yaw: number } | null {
    const S = this.st.get(p);
    if (!S) return null;
    const L = p.layout;
    const len = L.N * L.S;
    for (let k = 0; k < S.bodies.length; k++) {
      const b = S.bodies[k];
      if (b.slot < 0) continue;
      const s = (((S.phase % L.S) + k * L.S) % len + len) % len;
      const bu = L.lineU0 + s;
      if (Math.abs(bu - u) > L.S / 2) continue;
      const i = Math.min(L.N - 1, Math.floor(s / L.S));
      const painted = L.booths.length ? i > L.booths[b.booth].station : true;
      this.batch(L.lineDefs[b.def])?.remove(b.slot);
      b.slot = -1;
      p.toWorld(bu, L.hangY, L.lineV[0], _p);
      return { def: L.lineDefs[b.def], color: painted && L.booths.length ? L.booths[b.booth].color : i >= 6 ? PRIMER : RAW, x: _p.x, y: _p.y, z: _p.z, yaw: p.worldYaw(0) };
    }
    return null;
  }

  dispose(): void {
    for (const p of [...this.st.keys()]) this.siteGone(p);
  }
}

const _qr = new THREE.Quaternion();
const _qi = new THREE.Quaternion();
const _fx = new THREE.Vector3(1, 0, 0);
const _hp = new THREE.Vector3();
const _hq = new THREE.Quaternion();
const _lp = new THREE.Vector3();
const _lq = new THREE.Quaternion();
const _v = new THREE.Vector3();
const _e = new THREE.Euler();
export { stationU };
