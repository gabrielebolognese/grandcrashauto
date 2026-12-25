import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { reportError } from '../../core/debugOverlay';
import { DAMAGE } from './config';
import type { Destructible } from './Destructible';

/**
 * FR-0033 · The pile-up finale. A pile of wrecked cars (D01 vehicles / trailers that are dead or hurt, slow, close
 * together) holds a lot of fuel: once it has `cars` members, at least `minDead` of them burnt, and nothing new has
 * happened in it for `quiet` s, the fuel goes: a chain of growing blasts runs from the far end of the pile to its
 * middle (`chain` s) and ends in ONE fuel blast, sized by the number of cars and never smaller than `beat` × the
 * biggest fireball seen before it. From the first chain blast the pile is hushed: its cars die without their own
 * blast (their fuel went up in the finale), so the finale stays the last and the biggest explosion of the scene.
 *
 * All positions are kept ABSOLUTE (handles are; the floating origin never moves them). Scans run at 2 Hz over the
 * vehicle handles only (≤ a few hundred), no per-frame work while nothing is piled up.
 */

type FinaleBlast = (o: {
  position: THREE.Vector3; fireball?: number; radius?: number; impulse?: number; tier?: 'small' | 'medium' | 'huge';
  source?: string; shock?: boolean; cookoffs?: boolean;
}) => unknown;

interface Step {
  due: number;
  /** fireball radius (m) */
  r: number;
  /** the car it goes off at (null = where that car was / the pile's middle) */
  at: Destructible | null;
  /** the fuel blast itself */
  final: boolean;
  ax: number;
  ay: number;
  az: number;
}

interface Zone {
  ax: number;
  az: number;
  r2: number;
  /** every kind until (what the finale itself kills is part of it) · vehicles / trailers until */
  allUntil: number;
  until: number;
}

export interface FinaleHost {
  readonly ctx: GameContext;
  readonly originX: number;
  readonly originZ: number;
}

export interface FinaleState {
  mode: 'auto' | 'off';
  cars: number;
  quiet: number;
  phase: 'idle' | 'armed' | 'chain' | 'timer';
  /** the biggest pile right now (null = fewer than two wrecked cars together) */
  pile: { cars: number; burnt: number; x: number; z: number; radius: number } | null;
  /** s until the final blast (chain / timer), else null */
  finalIn: number | null;
  /** the biggest fireball (m) since the last finale / take start: the finale beats it */
  biggest: number;
  last: { cars: number; fireball: number; x: number; z: number; ago: number } | null;
  hushed: number;
}

const MAX_SCAN = 240;
const SRC_CHAIN = 'pileup.chain';
const SRC_FINALE = 'pileup.finale';

const _p = new THREE.Vector3();

export class PileFinale {
  /** Every vehicle / trailer handle with a body (registered by the system). */
  private cars = new Set<Destructible>();
  private cand: Destructible[] = [];
  private pile: Destructible[] = [];
  private pileX = 0;
  private pileY = 0;
  private pileZ = 0;
  private pileR = 0;
  private pileDead = 0;
  private lastN = 0;
  private lastDead = 0;
  private growT = 0;
  private reachedT = -1;
  private scanT = 0;
  private clock = 0;
  private steps: Step[] = [];
  private stepN = 0;
  private stepI = 0;
  /** the running finale: centre (ABSOLUTE), radius, cars, final fireball */
  private fx = 0;
  private fy = 0;
  private fz = 0;
  private fr = 0;
  private fn = 0;
  private fR = 0;
  /** `finale in S`: game clock of the final blast (-1 = none) · explicit fireball of the next finale (0 = by cars) */
  private timerAt = -1;
  private zones: Zone[] = [];
  private bigR = 0;
  private bigT = -1e9;
  private last: { cars: number; fireball: number; ax: number; az: number; t: number } | null = null;
  private offs: Array<() => void> = [];

  constructor(private host: FinaleHost) {
    for (let i = 0; i < 8; i++) this.steps.push({ due: 0, r: 0, at: null, final: false, ax: 0, ay: 0, az: 0 });
    for (let i = 0; i < 4; i++) this.zones.push({ ax: 0, az: 0, r2: 0, allUntil: -1, until: -1 });
    const ev = host.ctx.events;
    // the biggest fireball of the scene so far (ours excluded): the finale has to beat it
    this.offs.push(ev.on('blast', (e) => {
      if (e.source === SRC_FINALE || e.source === SRC_CHAIN) return;
      const R = e.fireball;
      if (!(R > 0) || R > 200) return; // a nuke is not something a pile of cars beats
      if (this.clock - this.bigT > DAMAGE.finale.memory) this.bigR = 0;
      if (R >= this.bigR) {
        this.bigR = R;
        this.bigT = this.clock;
      }
    }));
    // a new take / a cleaned-up world starts from nothing
    this.offs.push(ev.on('filming.sync', ({ start }) => {
      if (start) this.forget();
    }));
    this.offs.push(ev.on('physicsBudget.cleanup', () => this.forget()));
  }

  dispose(): void {
    for (const off of this.offs) off();
    this.offs.length = 0;
    this.cars.clear();
    this.cand.length = this.pile.length = 0;
    for (const s of this.steps) s.at = null;
  }

  add(h: Destructible): void {
    this.cars.add(h);
  }

  remove(h: Destructible): void {
    this.cars.delete(h);
    for (let i = 0; i < this.stepN; i++) if (this.steps[i].at === h) this.steps[i].at = null;
  }

  /** Restore / take start: no chain running, no hush, nothing remembered. */
  forget(): void {
    this.stepN = this.stepI = 0;
    for (const s of this.steps) s.at = null;
    for (const z of this.zones) z.until = z.allUntil = -1;
    this.timerAt = -1;
    this.bigR = 0;
    this.reachedT = -1;
    this.lastN = this.lastDead = 0;
    this.pile.length = 0;
  }

  // ─────────────────────────────── hush ───────────────────────────────
  /** Is a dying thing's own blast swallowed here? (ABSOLUTE x / z; `vehicle` = a vehicle or trailer) */
  hushed(ax: number, az: number, vehicle: boolean): boolean {
    const now = this.clock;
    for (const z of this.zones) {
      if ((vehicle ? z.until : z.allUntil) <= now) continue;
      const dx = ax - z.ax, dz = az - z.az;
      if (dx * dx + dz * dz <= z.r2) return true;
    }
    return false;
  }

  get hushing(): boolean {
    const now = this.clock;
    for (const z of this.zones) if (z.until > now) return true;
    return false;
  }

  private hush(ax: number, az: number, radius: number, allS: number, seconds: number): void {
    let z = this.zones[0];
    for (const c of this.zones) if (c.until < z.until) z = c;
    z.ax = ax;
    z.az = az;
    z.r2 = radius * radius;
    z.allUntil = this.clock + allS;
    z.until = this.clock + Math.max(allS, seconds);
  }

  // ─────────────────────────────── update ───────────────────────────────
  update(dt: number): void {
    this.clock += dt;
    const now = this.clock;
    if (this.stepN > 0) {
      while (this.stepI < this.stepN && this.steps[this.stepI].due <= now) this.fire(this.steps[this.stepI++]);
      if (this.stepI >= this.stepN) this.stepN = this.stepI = 0;
      return;
    }
    const F = DAMAGE.finale;
    // `finale in S`: start the chain so that its last blast lands on the second asked for
    if (this.timerAt >= 0) {
      if (now >= this.timerAt - F.chain) {
        const left = Math.max(0, this.timerAt - now);
        this.timerAt = -1;
        this.scan();
        if (this.pile.length >= 2) this.start(Math.min(F.chain, left));
      }
      return;
    }
    if (!F.on || this.cars.size < F.cars) return;
    if ((this.scanT += dt) < 0.5) return;
    this.scanT = 0;
    this.scan();
    const n = this.pile.length;
    if (n > this.lastN || this.pileDead > this.lastDead) this.growT = now;
    this.lastN = n;
    this.lastDead = this.pileDead;
    if (n < F.cars || this.pileDead < F.minDead) {
      this.reachedT = -1;
      return;
    }
    if (this.reachedT < 0) this.reachedT = now;
    if (now - this.growT >= F.quiet || now - this.reachedT >= F.maxWait) this.start(F.chain);
  }

  /** The biggest pile of wrecked cars → this.pile (+ centre, radius, burnt count). */
  private scan(): void {
    const F = DAMAGE.finale;
    const c = this.cand;
    const now = this.clock;
    c.length = 0;
    const slow2 = F.slow * F.slow;
    for (const h of this.cars) {
      if (!h.registered || h.spent) continue;
      if (h._dead) {
        // a wreck that burnt out long ago holds no fuel
        if (now - h.diedAt > F.fresh) {
          h.spent = true;
          continue;
        }
      } else if (!(h.hp < h.spec.hp * F.hurt)) continue;
      const b = h.spec.pushBody;
      if (b && b.isValid()) {
        const v = b.linvel();
        if (v.x * v.x + v.y * v.y + v.z * v.z > slow2) continue; // still flying / still driving: not in the pile yet
      }
      c.push(h);
      if (c.length >= MAX_SCAN) break;
    }
    const pile = this.pile;
    pile.length = 0;
    this.pileDead = 0;
    const n = c.length;
    if (n < 2) {
      c.length = 0;
      return;
    }
    // the densest car, then the centroid of its neighbours
    const link2 = F.radius * F.radius;
    let best = 0, bestN = -1;
    for (let i = 0; i < n; i++) {
      const a = c[i];
      let k = 0;
      for (let j = 0; j < n; j++) {
        const dx = c[j].ax - a.ax, dz = c[j].az - a.az;
        if (dx * dx + dz * dz <= link2) k++;
      }
      if (k > bestN) {
        bestN = k;
        best = i;
      }
    }
    let cx = 0, cz = 0, k = 0;
    const a = c[best];
    for (let j = 0; j < n; j++) {
      const dx = c[j].ax - a.ax, dz = c[j].az - a.az;
      if (dx * dx + dz * dz > link2) continue;
      cx += c[j].ax;
      cz += c[j].az;
      k++;
    }
    cx /= k;
    cz /= k;
    // members: within reach of that centroid; then the centre, the lowest car and the radius of the pile
    const reach2 = F.reach * F.reach;
    let sx = 0, sz = 0, sy = Infinity;
    for (let j = 0; j < n; j++) {
      const dx = c[j].ax - cx, dz = c[j].az - cz;
      if (dx * dx + dz * dz > reach2) continue;
      pile.push(c[j]);
      sx += c[j].ax;
      sz += c[j].az;
      if (c[j].ay < sy) sy = c[j].ay;
      if (c[j]._dead) this.pileDead++;
    }
    c.length = 0;
    const m = pile.length;
    if (m < 2) {
      pile.length = 0;
      this.pileDead = 0;
      return;
    }
    sx /= m;
    sz /= m;
    let r2 = 0;
    for (let j = 0; j < m; j++) {
      const dx = pile[j].ax - sx, dz = pile[j].az - sz;
      const d2 = dx * dx + dz * dz;
      if (d2 > r2) r2 = d2;
      pile[j].stamp2 = d2;
    }
    this.pileX = sx;
    this.pileY = sy;
    this.pileZ = sz;
    this.pileR = Math.sqrt(r2) + 6;
  }

  /** The fireball (m) a pile of n cars ends in. */
  private fireballFor(n: number): number {
    const F = DAMAGE.finale;
    if (this.clock - this.bigT > F.memory) this.bigR = 0;
    const beat = this.bigR > 0 ? this.bigR * F.beat + 1 : 0;
    if (F.metres > 0) return Math.min(F.max, Math.max(F.metres, this.bigR * 1.25));
    // the explosion-power slider (G09) shrinks or grows it like every other fireball; the promise (× beat) holds anyway
    const g9 = this.host.ctx.physicsSliders?.values.explosion;
    const k = g9 !== undefined && g9 > 0 ? Math.cbrt(g9) : 1;
    return Math.min(F.max, Math.max((F.base + F.perCar * Math.sqrt(n)) * F.size * k, beat, 6));
  }

  /** The chain starts now and ends in the final blast `dur` s from now. */
  private start(dur: number): void {
    const F = DAMAGE.finale;
    const pile = this.pile;
    const n = pile.length;
    if (n < 2 || this.stepN > 0) return;
    const now = this.clock;
    const R = this.fireballFor(n);
    this.fx = this.pileX;
    this.fy = this.pileY;
    this.fz = this.pileZ;
    this.fr = this.pileR;
    this.fn = n;
    this.fR = R;
    // from now on nothing in the pile blows up by itself: the chain and the finale are its blasts
    this.hush(this.pileX, this.pileZ, this.pileR + F.pad, dur + 3, dur + F.hush);
    // precursors: the farthest cars first, walking in, each bigger and sooner than the one before
    const k = dur < 0.4 ? 0 : Math.min(6, Math.max(3, Math.round(n / 8)), n - 1);
    pile.sort(farFirst);
    let s = 0;
    for (let i = 0; i < k; i++) {
      const st = this.steps[s++];
      const h = pile[Math.min(n - 1, Math.floor((i * (n - 1)) / k))];
      st.due = now + dur * Math.pow(i / k, 0.7);
      st.r = Math.max(2.5, R * (0.2 + (0.3 * i) / Math.max(1, k - 1)));
      st.at = h;
      st.final = false;
      st.ax = h.ax;
      st.ay = h.ay;
      st.az = h.az;
    }
    const fin = this.steps[s++];
    fin.due = now + dur;
    fin.r = R;
    fin.at = null;
    fin.final = true;
    fin.ax = this.pileX;
    fin.ay = this.pileY;
    fin.az = this.pileZ;
    this.stepN = s;
    this.stepI = 0;
    this.reachedT = -1;
    this.lastN = this.lastDead = 0;
    pile.length = 0;
    this.host.ctx.events.emit('pileup.finale', { phase: 'chain', cars: n, fireball: R, x: this.fx, z: this.fz, seconds: dur });
    if (dur <= 0) this.update(0);
  }

  private fire(st: Step): void {
    const F = DAMAGE.finale;
    const { ctx } = this.host;
    const ox = this.host.originX, oz = this.host.originZ;
    const final = st.final;
    const h = st.at;
    st.at = null;
    let ax = st.ax, ay = st.ay, az = st.az;
    if (h && h.registered) {
      ax = h.ax;
      ay = h.ay;
      az = h.az;
    }
    // the cars it takes: the hurt ones in reach die now (hushed: without a blast of their own)
    const reach = final ? this.fr : st.r * 1.6;
    const cx = final ? this.fx : ax, cz = final ? this.fz : az;
    const reach2 = reach * reach, spent2 = (this.fr + F.pad) * (this.fr + F.pad);
    for (const c of this.cars) {
      if (!c.registered) continue;
      const dx = c.ax - cx, dz = c.az - cz;
      const d2 = dx * dx + dz * dz;
      if (d2 <= reach2 && !c._dead && c.hp < c.spec.hp * F.hurt) {
        try {
          c.kill();
        } catch (err) {
          reportError('[damage] pile-up finale: kill threw', err);
        }
      }
      // after the final blast the pile holds no fuel: it never counts again (a restore / repair refuels it)
      if (final && d2 <= spent2 && (c._dead || c.hp < c.spec.hp * F.hurt)) c.spent = true;
    }
    let gy = ay;
    try {
      const g = ctx.world.groundHeightNear ? ctx.world.groundHeightNear(ax - ox, ay, az - oz) : ctx.world.groundHeightAt(ax - ox, az - oz);
      if (Number.isFinite(g)) gy = Math.max(g, Math.min(ay, g + 3));
    } catch {
      /* keep the car's height */
    }
    _p.set(ax - ox, gy + (final ? 1.2 : 0.8), az - oz);
    const blast = (ctx.fx as unknown as { blast?: FinaleBlast }).blast;
    try {
      if (typeof blast === 'function') {
        if (final) {
          blast.call(ctx.fx, {
            position: _p, fireball: st.r, radius: Math.max(st.r * F.reachK, Math.min(this.fr, 60)), impulse: F.impulse,
            tier: st.r >= F.hugeFrom ? 'huge' : 'medium', source: SRC_FINALE, cookoffs: false,
          });
        } else {
          blast.call(ctx.fx, {
            position: _p, fireball: st.r, radius: st.r * 2, impulse: F.chainImpulse, tier: st.r < 5 ? 'small' : 'medium',
            source: SRC_CHAIN, shock: false, cookoffs: false,
          });
        }
      } else {
        // no F01: a plain D01 blast (damage + the generic fireball through the legacy event)
        ctx.damage?.apply({ position: _p, radius: st.r * 2, impulse: final ? F.impulse : F.chainImpulse, kind: 'explosion', source: final ? SRC_FINALE : SRC_CHAIN });
      }
    } catch (err) {
      reportError('[damage] pile-up finale: blast threw', err);
    }
    if (!final) return;
    // what is left of the fuel burns as one pool under the wrecks
    try {
      if (F.fire > 0) ctx.fx.fuelFire?.({ position: _p, size: Math.min(14, st.r * 0.5), duration: F.fire, onWater: false });
    } catch (err) {
      reportError('[damage] pile-up finale: fuel fire threw', err);
    }
    this.last = { cars: this.fn, fireball: st.r, ax: this.fx, az: this.fz, t: this.clock };
    this.bigR = 0; // the next pile only has to beat what comes after this one
    ctx.events.emit('pileup.finale', { phase: 'blast', cars: this.fn, fireball: st.r, x: this.fx, z: this.fz, seconds: 0 });
    ctx.events.emit('toast', { text: `💥 PILE-UP FINALE ×${this.fn}`, ms: 2600 });
    ctx.events.emit('vibrate', { pattern: [60, 40, 160] });
  }

  // ─────────────────────────────── commands ───────────────────────────────
  /** Blow the biggest pile now (any size ≥ 2): the chain, then the blast `chain` s later. */
  now(): string {
    if (this.stepN > 0) return `the finale is running: the blast in ${Math.max(0, this.steps[this.stepN - 1].due - this.clock).toFixed(1)} s`;
    this.timerAt = -1;
    this.scan();
    const n = this.pile.length;
    if (n < 2) return 'error: no pile-up here (it takes at least two wrecked or dented cars standing together; fresh ones: a wreck burnt out for 2 minutes does not count)';
    const R = this.fireballFor(n);
    const dur = DAMAGE.finale.chain;
    this.start(dur);
    return `pile-up finale: ${n} cars go up, the chain runs now and the fuel blast (fireball ${R.toFixed(1)} m, the biggest so far) lands in ${dur.toFixed(1)} s; after it the pile burns out without more blasts for ${DAMAGE.finale.hush} s`;
  }

  /** The final blast lands exactly `s` game seconds from now, on whatever pile there is then. */
  inSeconds(s: number): string {
    if (this.stepN > 0) return 'error: a finale is running already';
    this.timerAt = this.clock + Math.max(0, s);
    return `pile-up finale timed: the fuel blast lands in ${Math.max(0, s).toFixed(1)} s (game time) on the biggest pile of wrecked cars there is then (the chain starts ${Math.min(s, DAMAGE.finale.chain).toFixed(1)} s before it); nothing happens if there is no pile`;
  }

  cancel(): void {
    this.timerAt = -1;
  }

  state(): FinaleState {
    const F = DAMAGE.finale;
    const now = this.clock;
    if (this.stepN === 0) this.scan();
    const n = this.pile.length;
    const running = this.stepN > 0;
    let hushed = 0;
    for (const z of this.zones) if (z.until > now) hushed++;
    return {
      mode: F.on ? 'auto' : 'off',
      cars: F.cars,
      quiet: F.quiet,
      phase: running ? 'chain' : this.timerAt >= 0 ? 'timer' : F.on && n >= F.cars && this.pileDead >= F.minDead ? 'armed' : 'idle',
      pile: n >= 2 ? { cars: n, burnt: this.pileDead, x: Math.round(this.pileX), z: Math.round(this.pileZ), radius: Math.round(this.pileR) } : null,
      finalIn: running ? Math.round(Math.max(0, this.steps[this.stepN - 1].due - now) * 10) / 10 : this.timerAt >= 0 ? Math.round(Math.max(0, this.timerAt - now) * 10) / 10 : null,
      biggest: Math.round((now - this.bigT > F.memory ? 0 : this.bigR) * 10) / 10,
      last: this.last ? { cars: this.last.cars, fireball: Math.round(this.last.fireball * 10) / 10, x: Math.round(this.last.ax), z: Math.round(this.last.az), ago: Math.round(now - this.last.t) } : null,
      hushed,
    };
  }
}

function farFirst(a: Destructible, b: Destructible): number {
  return b.stamp2 - a.stamp2;
}

declare module '../../core/events' {
  interface GameEvents {
    /** FR-0033: a pile-up's fuel goes. `chain` = the growing blasts start, the fuel blast lands in `seconds`; `blast`
     *  = the fuel blast itself (the biggest fireball of the scene). x / z ABSOLUTE. */
    'pileup.finale': { phase: 'chain' | 'blast'; cars: number; fireball: number; x: number; z: number; seconds: number };
  }
}
