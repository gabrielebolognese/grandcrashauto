import * as THREE from 'three';
import { CONFIG } from '../../config';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import type { FxKit } from '../../fx/kit';
import { ParticlePool, Spawn } from '../../fx/ParticlePool';
import { CELL, RAMP } from '../../fx/textures';
import { Rng, hashString } from '../../core/rng';
import { len2, len3 } from '../../core/math';
import { playerPose } from '../../game/coreCommands';
import { Barge } from './Barge';
import { FW } from './config';
import { Burster, COLORS, GOLD, PAT, PAT_NAMES, WHITE } from './Patterns';

export type FireworksState = 'idle' | 'show' | 'finale' | 'chaos' | 'ending';

declare module '../../core/events' {
  interface GameEvents {
    /** Y10: the show started / reached its finale / the barge blew / it ended. position = the barge (LOCAL). */
    fireworks: { state: 'start' | 'finale' | 'barge' | 'end'; position: THREE.Vector3 };
  }
}

const CAP = 160;
const REC = 96;
const RECENT = 16;
const F_FLAT = 1, F_WHISTLE = 2, F_FACTORY = 4, F_LAST = 8;

const _p = new THREE.Vector3();
const _v = new THREE.Vector3();
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _n = new THREE.Vector3();
const _dir = new THREE.Vector3();

/** Height reached at its apex by a shell that leaves at the speed stopping exactly at tb (drag k, gravity g). */
function apexHeight(tb: number, k: number, g: number): number {
  return (g / (k * k)) * (Math.exp(k * tb) - 1) - (g * tb) / k;
}

/** The rise time tb (s) for a burst height h (bisection on the monotonic apexHeight). */
function riseTime(h: number, k: number, g: number): number {
  let lo = 0.3, hi = 8;
  for (let i = 0; i < 24; i++) {
    const m = (lo + hi) / 2;
    if (apexHeight(m, k, g) < h) lo = m;
    else hi = m;
  }
  return (lo + hi) / 2;
}

/**
 * Y10 · Fireworks show (feature 'fireworks', slot fx). A seeded 90 s program (opening → body → build → finale) fires
 * shells from a barge anchored off the nearest shore. Shells are SoA records (≤ 160 live, closed-form ballistic with
 * drag: the GPU head spark follows the exact same path), bursts write their stars into ONE dedicated particle pool
 * that shares fx's glow material (no new program, 1 draw call while anything is alive), coloured flashes go through
 * fx's pooled lights, sound through IAudio.cineFireworks (distance-delayed). The barge is a D01 target: kill it and
 * everything left goes up sideways for 6 s, then the barge blows (F01 huge) and sinks.
 */
export class FireworksSystem implements FeatureSystem {
  readonly name = 'fireworks';
  state: FireworksState = 'idle';
  program: 'show' | 'finale' = 'show';
  /** Seconds since the show started (game time). */
  t = 0;
  launched = 0;
  bursts = 0;
  starsWritten = 0;
  hitsOnPlane = 0;
  keepTime = false;
  lastReport = '';

  private kit: FxKit | null = null;
  private pool: ParticlePool | null = null;
  private burster: Burster | null = null;
  private poolCap = 0;
  barge: Barge | null = null;
  private rng = new Rng(1);
  private showN = 0;
  private acc = 0;
  private bodyRate = 3;
  private bodyT = 0;
  private finaleSent = false;
  private wordSent = false;
  private endT = 0;
  private chaosT = 0;
  private chaosLeft = 0;
  private chaosAcc = 0;
  private chaosBlew = false;
  private lightTok = 4;
  private blastTok = 4;
  private cheerT = 0;
  private tubeN = 0;
  private offs: (() => void)[] = [];
  private readonly s = new Spawn();

  // ── shells (SoA, LOCAL) ──
  private readonly live = new Uint8Array(CAP);
  private readonly ax = new Float32Array(CAP);
  private readonly ay = new Float32Array(CAP);
  private readonly az = new Float32Array(CAP);
  private readonly vx = new Float32Array(CAP);
  private readonly vy = new Float32Array(CAP);
  private readonly vz = new Float32Array(CAP);
  private readonly kk = new Float32Array(CAP);
  private readonly t0 = new Float64Array(CAP);
  private readonly tb = new Float32Array(CAP);
  private readonly pat = new Uint8Array(CAP);
  private readonly c1 = new Uint8Array(CAP);
  private readonly c2 = new Uint8Array(CAP);
  private readonly big = new Float32Array(CAP);
  private readonly flags = new Uint8Array(CAP);
  private readonly trailT = new Float64Array(CAP);
  private readonly chkT = new Float64Array(CAP);
  private readonly cx = new Float32Array(CAP);
  private readonly cy = new Float32Array(CAP);
  private readonly cz = new Float32Array(CAP);
  private nLive = 0;
  /** S07 site a stray shell is flying to (chain to the factory). */
  private factory: { ignite(): void } | null = null;

  // ── star budget: what each burst wrote and when it dies ──
  private readonly recDeath = new Float64Array(REC);
  private readonly recCount = new Float32Array(REC);
  private recI = 0;

  // ── recent bursts (planes flying through) ──
  private readonly rbX = new Float32Array(RECENT);
  private readonly rbY = new Float32Array(RECENT);
  private readonly rbZ = new Float32Array(RECENT);
  private readonly rbT = new Float64Array(RECENT);
  private readonly rbV = new Float32Array(RECENT);
  private readonly rbHit = new Uint8Array(RECENT);
  private rbI = 0;

  constructor(private readonly ctx: GameContext) {}

  init(): void {
    const ev = this.ctx.events;
    this.offs.push(
      ev.on('originShift', (e) => this.shift(e.delta.x, e.delta.z)),
      ev.on('qualityChanged', () => this.resizePool()),
    );
  }

  // ─────────────────────────────── setup ───────────────────────────────
  private ensure(): boolean {
    if (this.pool) return true;
    const kit = (this.ctx.fx as unknown as { particleKit?: FxKit | null }).particleKit ?? null;
    const root = kit?.glow?.mesh?.parent;
    if (!kit || !root) return false;
    this.kit = kit;
    this.poolCap = this.capFor();
    // ONE extra pool sharing fx's glow material + root: no new shader program, origin-shifted with the fx root
    this.pool = new ParticlePool('fireworks', this.poolCap, kit.glow.mesh.material as THREE.Material, 11, root);
    this.pool.mesh.userData.owner = 'fireworks';
    root.add(this.pool.mesh);
    this.burster = new Burster(this.pool);
    return true;
  }

  private capFor(): number {
    const P = FW.pool;
    if (this.ctx.quality.isMobile) return P.mobile;
    const l = this.ctx.quality.level;
    return l === 'low' ? P.low : l === 'high' ? P.high : P.medium;
  }

  private share(): number {
    const Q = FW.quality;
    if (this.ctx.quality.isMobile) return Q.mobile;
    const l = this.ctx.quality.level;
    return l === 'low' ? Q.low : l === 'high' ? Q.high : Q.medium;
  }

  private get low(): boolean {
    return this.ctx.quality.level === 'low';
  }

  private resizePool(): void {
    if (!this.pool) return;
    const c = this.capFor();
    if (c === this.poolCap) return;
    this.poolCap = c;
    this.pool.resize(c);
    this.recDeath.fill(0);
  }

  private liveStars(now: number): number {
    let n = 0;
    for (let i = 0; i < REC; i++) if (this.recDeath[i] > now) n += this.recCount[i];
    return n;
  }

  // ─────────────────────────────── placement ───────────────────────────────
  private waterAt(x: number, z: number): number | null {
    try {
      const w = this.ctx.terrain?.waterAt?.(x, z);
      if (w !== null && w !== undefined && Number.isFinite(w)) {
        const g = this.ctx.world.groundHeightAt(x, z);
        return Number.isFinite(g) && g > w - 3 ? null : w;
      }
      if (this.ctx.world.isDeepWater(x, z)) return CONFIG.world.waterLevel ?? 0;
    } catch {
      /* far queries can fail before chunks exist */
    }
    return null;
  }

  private groundAt(x: number, z: number): number {
    try {
      const g = this.ctx.world.groundHeightAt(x, z);
      return Number.isFinite(g) ? g : 0;
    } catch {
      return 0;
    }
  }

  /**
   * Where the barge goes (LOCAL). `at` given: the water nearest that point (≤ 700 m), else that point on land. No
   * `at`: Lake City's beach concert (500 m out in front of it) when within 3 km, else the nearest shore around the
   * player, 300–700 m out; nothing wet within 2.5 km → a launch pad 400 m ahead on the ground.
   */
  private spot(at: THREE.Vector3 | null, out: { x: number; y: number; z: number; yaw: number; where: string }): void {
    const B = FW.barge;
    if (at) {
      const w0 = this.waterAt(at.x, at.z);
      if (w0 !== null) {
        out.x = at.x; out.z = at.z; out.y = w0; out.yaw = 0; out.where = 'on the water there';
        return;
      }
      for (let r = 50; r <= 700; r += 50)
        for (let k = 0; k < 12; k++) {
          const a = (k / 12) * Math.PI * 2;
          const x = at.x + Math.sin(a) * r, z = at.z + Math.cos(a) * r;
          const w = this.waterAt(x, z);
          if (w === null) continue;
          out.x = x; out.z = z; out.y = w; out.yaw = a; out.where = `on the water ${r} m from there`;
          return;
        }
      out.x = at.x; out.z = at.z; out.y = this.groundAt(at.x, at.z); out.yaw = 0; out.where = 'on land (a launch pad)';
      return;
    }
    const me = playerPose(this.ctx);
    const cc = this.ctx.world.data?.concert;
    if (cc) {
      const fx = (cc.floor.minX + cc.floor.maxX) / 2, fz = (cc.floor.minZ + cc.floor.maxZ) / 2;
      if (len2(fx - me.position.x, fz - me.position.z) < 3000) {
        // the sea is south of the beach (+Z): find the waterline, then go `dist` out
        for (let d = 0; d <= 1500; d += 20) {
          if (this.waterAt(fx, fz + d) === null) continue;
          const z = fz + d + B.dist;
          const w = this.waterAt(fx, z) ?? this.waterAt(fx, fz + d + B.minDist);
          if (w === null) break;
          out.x = fx; out.z = this.waterAt(fx, z) !== null ? z : fz + d + B.minDist; out.y = w; out.yaw = Math.PI / 2;
          out.where = 'off the beach in front of the concert';
          return;
        }
      }
    }
    // nearest shore around the player: 16 rays
    let best = Infinity, bx = 0, bz = 0, by = 0, byaw = 0;
    for (let k = 0; k < 16; k++) {
      const a = (k / 16) * Math.PI * 2;
      const sx = Math.sin(a), sz = Math.cos(a);
      for (let r = 0; r <= 2500 && r < best; r += 100) {
        if (this.waterAt(me.position.x + sx * r, me.position.z + sz * r) === null) continue;
        for (const off of [B.dist, (B.minDist + B.dist) / 2, B.minDist, 150]) {
          const x = me.position.x + sx * (r + off), z = me.position.z + sz * (r + off);
          const w = this.waterAt(x, z);
          if (w === null) continue;
          best = r;
          bx = x; bz = z; by = w; byaw = a + Math.PI / 2;
          break;
        }
        break;
      }
    }
    if (best < Infinity) {
      out.x = bx; out.z = bz; out.y = by; out.yaw = byaw; out.where = `on the water ${Math.round(best)} m + offshore`;
      return;
    }
    const x = me.position.x + me.forward.x * 400, z = me.position.z + me.forward.z * 400;
    out.x = x; out.z = z; out.y = this.groundAt(x, z); out.yaw = me.yaw + Math.PI / 2; out.where = 'on land 400 m ahead (no water nearby)';
  }

  // ─────────────────────────────── control ───────────────────────────────
  /** Start a show (or the finale only). `at` LOCAL or null (nearest lake / concert). */
  start(kind: 'show' | 'finale', at: THREE.Vector3 | null, keepTime: boolean): string {
    if (!this.ensure()) return 'error: fx not ready yet';
    if (!this.barge) this.barge = new Barge(this.ctx);
    const sp = { x: 0, y: 0, z: 0, yaw: 0, where: '' };
    // a running show keeps its barge (unless a place is given or it sank)
    const reuse = !at && this.barge.placed && !this.barge.dead && this.barge.sink < 0;
    if (!reuse) {
      this.spot(at, sp);
      this.barge.place(sp.x, sp.y, sp.z, sp.yaw);
      this.barge.onDestroyed = () => this.chaos();
      this.barge.onHit = () => {
        // a hit shakes a few shells loose
        if (this.state === 'show' || this.state === 'finale') this.acc += 0.6;
      };
    } else sp.where = 'from the same barge';
    this.program = kind;
    this.state = kind === 'finale' ? 'finale' : 'show';
    this.t = 0;
    this.acc = 0.95;
    this.finaleSent = kind === 'finale';
    this.wordSent = false;
    this.endT = 0;
    this.chaosBlew = false;
    this.showN++;
    this.rng = Rng.from(CONFIG.game.seed, hashString('fireworks'), this.showN);
    this.bodyRate = (FW.program.bodyMin + FW.program.bodyMax) / 2;
    this.keepTime = keepTime || FW.keepTime;
    if (!this.keepTime) this.ctx.env.setTime?.(FW.hour);
    const bp = this.barge.pos;
    this.ctx.events.emit('fireworks', { state: kind === 'finale' ? 'finale' : 'start', position: bp.clone() });
    try {
      this.ctx.npcs.film?.(bp, true, 30, 2500, 0.35);
    } catch {
      /* C04 optional */
    }
    const o = this.ctx.origin.offset;
    this.lastReport = `🎆 ${kind === 'finale' ? 'finale (20 s)' : 'show (90 s)'} from a barge ${sp.where} at ${Math.round(bp.x + o.x)} ${Math.round(bp.z + o.z)}${this.keepTime ? '' : ' · clock 22:30'}`;
    return this.lastReport;
  }

  stop(): string {
    const was = this.state;
    this.state = 'idle';
    this.live.fill(0);
    this.nLive = 0;
    this.pool?.clear();
    this.recDeath.fill(0);
    this.barge?.hide();
    this.factory = null;
    if (was !== 'idle' && this.barge) this.ctx.events.emit('fireworks', { state: 'end', position: this.barge.pos.clone() });
    return was === 'idle' ? 'no show running (barge removed)' : '🎆 show stopped';
  }

  /** Blow the barge up now (D01 kill → chaos). Starts a show first when none runs. */
  blowBarge(): string {
    if (!this.barge?.placed || this.barge.dead || this.state === 'idle') {
      const r = this.start('show', null, false);
      if (r.startsWith('error')) return r;
      this.t = 12;
    }
    const b = this.barge!;
    if (b.handle && !b.handle.dead) b.handle.kill();
    if (!b.dead) {
      b.dead = true;
      this.chaos();
    }
    return '💥 the barge is going up: everything left fires at once';
  }

  // ─────────────────────────────── program ───────────────────────────────
  private rate(): number {
    const P = FW.program;
    const t = this.t;
    let r: number;
    if (this.program === 'finale') {
      if (t >= P.finaleOnly) return -1;
      r = t < 4 ? 6 + (P.finaleRate - 6) * (t / 4) : P.finaleRate;
    } else {
      const e1 = P.opening, e2 = e1 + P.body, e3 = e2 + P.build, e4 = e3 + P.finale;
      if (t < e1) r = P.openRate;
      else if (t < e2) r = this.bodyRate;
      else if (t < e3) r = P.buildRate;
      else if (t < e4) {
        if (!this.finaleSent) {
          this.finaleSent = true;
          this.state = 'finale';
          if (this.barge) this.ctx.events.emit('fireworks', { state: 'finale', position: this.barge.pos.clone() });
        }
        r = P.finaleRate;
      } else return -1;
    }
    return this.low ? Math.min(r, FW.lowRate) : r;
  }

  private phase(): 0 | 1 | 2 | 3 {
    if (this.program === 'finale') return 3;
    const P = FW.program;
    const t = this.t;
    return t < P.opening ? 0 : t < P.opening + P.body ? 1 : t < P.opening + P.body + P.build ? 2 : 3;
  }

  private launchProgram(): void {
    const R = this.rng;
    const ph = this.phase();
    let pat: number;
    let big = 1;
    const r = R.next();
    if (ph === 0) {
      pat = r < 0.4 ? PAT.PEONY : r < 0.6 ? PAT.CHRYS : r < 0.8 ? PAT.WILLOW : PAT.RING;
      big = 1.25;
    } else if (ph === 1) {
      pat =
        r < 0.2 ? PAT.PEONY : r < 0.33 ? PAT.CHRYS : r < 0.43 ? PAT.WILLOW : r < 0.52 ? PAT.RING : r < 0.61 ? PAT.PALM : r < 0.7 ? PAT.CROSSETTE
        : r < 0.78 ? PAT.CRACKLE : r < 0.85 ? PAT.STROBE : r < 0.9 ? PAT.HEART : r < 0.94 ? PAT.SMILEY : PAT.PEONY;
    } else if (ph === 2) {
      pat = r < 0.35 ? PAT.STROBE : r < 0.6 ? PAT.CRACKLE : r < 0.8 ? PAT.CROSSETTE : PAT.PEONY;
      big = 0.9;
    } else {
      pat = r < 0.22 ? PAT.SALUTE : r < 0.42 ? PAT.PEONY : r < 0.56 ? PAT.CHRYS : r < 0.68 ? PAT.WILLOW : r < 0.76 ? PAT.CRACKLE : r < 0.84 ? PAT.PALM : r < 0.92 ? PAT.RING : PAT.STROBE;
      big = 1.3;
    }
    const c1 = R.int(0, COLORS.length - 1);
    const c2 = (c1 + 1 + R.int(0, COLORS.length - 2)) % COLORS.length;
    const H = FW.heights;
    const h = ph === 2 ? R.range(H.min, (H.min + H.max) / 2) : R.range(H.min, H.max);
    // fans: the racks lean a little; finale shells spread wider
    const a = R.range(0, Math.PI * 2);
    const vh = R.range(0, ph === 3 ? 34 : 22);
    this.launch(pat, c1, c2, big, h, Math.sin(a) * vh, Math.cos(a) * vh, R.chance(0.2) ? F_WHISTLE : 0, H.k);
  }

  /**
   * T8-N11-b · one shell from any LOCAL point (no barge needed): it bursts exactly `tb` s (game time) after launch,
   * `h` m above `from` (default: the apex for that rise time) and (dx, dz) m off to the side. Beat-synced shows pick
   * tb = beats × spb so the burst lands on the beat. false = no free slot / fx not ready.
   */
  shell(from: THREE.Vector3, tb: number, o: { dx?: number; dz?: number; h?: number; pat?: number; c1?: number; c2?: number; big?: number; whistle?: boolean } = {}): boolean {
    if (!this.ensure()) return false;
    let i = -1;
    for (let j = 0; j < CAP; j++)
      if (!this.live[j]) {
        i = j;
        break;
      }
    if (i < 0) return false;
    const k = FW.heights.k, g = FW.heights.gravity;
    tb = Math.min(8, Math.max(0.4, tb));
    const f = (1 - Math.exp(-k * tb)) / k;
    const h = o.h ?? apexHeight(tb, k, g);
    const term = -g / k;
    const vy = (h - term * tb) / f + term;
    const n = COLORS.length;
    const c1 = ((o.c1 ?? Math.floor(Math.random() * n)) % n + n) % n;
    const c2 = ((o.c2 ?? c1 + 1) % n + n) % n;
    this.setShell(i, from, (o.dx ?? 0) / f, vy, (o.dz ?? 0) / f, k, tb, o.pat ?? PAT.PEONY, c1, c2, o.big ?? 1, o.whistle ? F_WHISTLE : 0);
    return true;
  }

  /** Fire one shell from the barge: burst height h above the deck, horizontal launch speed (hx, hz). */
  private launch(pat: number, c1: number, c2: number, big: number, h: number, hx: number, hz: number, flags: number, k: number): number {
    const b = this.barge;
    if (!b || !this.kit || !this.burster) return -1;
    let i = -1;
    for (let j = 0; j < CAP; j++)
      if (!this.live[j]) {
        i = j;
        break;
      }
    if (i < 0) return -1;
    const g = FW.heights.gravity;
    const tb = riseTime(h, k, g);
    const vy = (g / k) * (Math.exp(k * tb) - 1);
    b.tube(this.tubeN++, _p);
    this.setShell(i, _p, hx, vy, hz, k, tb, pat, c1, c2, big, flags);
    return i;
  }

  private setShell(i: number, P: THREE.Vector3, vx: number, vy: number, vz: number, k: number, tb: number, pat: number, c1: number, c2: number, big: number, flags: number): void {
    const now = this.kit!.time;
    this.live[i] = 1;
    this.nLive++;
    this.ax[i] = P.x;
    this.ay[i] = P.y;
    this.az[i] = P.z;
    this.vx[i] = vx;
    this.vy[i] = vy;
    this.vz[i] = vz;
    this.kk[i] = k;
    this.t0[i] = now;
    this.tb[i] = tb;
    this.pat[i] = pat;
    this.c1[i] = c1;
    this.c2[i] = c2;
    this.big[i] = big;
    this.flags[i] = flags;
    this.trailT[i] = now + 0.05;
    this.chkT[i] = now;
    this.cx[i] = P.x;
    this.cy[i] = P.y;
    this.cz[i] = P.z;
    this.launched++;
    this.burster!.head(P, vx, vy, vz, k, FW.heights.gravity, tb, now, big > 1.2);
    const au = this.ctx.audio.cineFireworks;
    if (au && this.ctx.audio.unlocked) {
      au.launch(P);
      if (flags & F_WHISTLE) au.whistle(P, tb);
    }
  }

  /** Closed-form shell position / velocity after age t (same as the GPU head spark). */
  private shellAt(i: number, t: number, outP: THREE.Vector3, outV: THREE.Vector3 | null): void {
    const k = this.kk[i];
    const g = FW.heights.gravity;
    const vx = this.vx[i], vy = this.vy[i], vz = this.vz[i];
    if (k > 0.001) {
      const e = Math.exp(-k * t);
      const f = (1 - e) / k;
      const term = -g / k;
      outP.set(this.ax[i] + vx * f, this.ay[i] + term * t + (vy - term) * f, this.az[i] + vz * f);
      if (outV) outV.set(vx * e, term + (vy - term) * e, vz * e);
    } else {
      outP.set(this.ax[i] + vx * t, this.ay[i] + vy * t - 0.5 * g * t * t, this.az[i] + vz * t);
      if (outV) outV.set(vx, vy - g * t, vz);
    }
  }

  // ─────────────────────────────── the finale gone wrong ───────────────────────────────
  private chaos(): void {
    if (this.state === 'chaos' || !this.barge) return;
    this.state = 'chaos';
    this.chaosT = 0;
    this.chaosAcc = 0;
    this.chaosBlew = false;
    this.chaosLeft = Math.max(200, FW.barge.chaosShells);
    const bp = this.barge.pos;
    this.ctx.events.emit('fireworks', { state: 'barge', position: bp.clone() });
    // the first rack goes: a medium blast on deck
    _p.set(bp.x, bp.y + 3, bp.z);
    this.ctx.fx.blast?.({ position: _p, tier: 'medium', radius: 12, sourceRef: this.barge, source: 'fireworks.barge', fires: false });
    this.factoryShot();
  }

  /** S07 chain to the factory: a fireworks factory within 2 km → 50 %: a stray shell flies there and lights it. */
  private factoryShot(): void {
    const chain = this.ctx.features.chain;
    const b = this.barge;
    if (!chain?.sites || !b || Math.random() >= 0.5) return;
    const o = this.ctx.origin.offset;
    let best: { ax: number; ay: number; az: number } | null = null;
    let bd = 2000;
    let site: unknown = null;
    for (const s of chain.sites.values()) {
      if (s.kind !== 'fireworks') continue;
      const d = len2(s.ax - o.x - b.pos.x, s.az - o.z - b.pos.z);
      if (d < bd) {
        bd = d;
        best = s;
        site = s;
      }
    }
    if (!best) return;
    const i = this.freeSlot();
    if (i < 0) return;
    const k = 0.05, g = FW.heights.gravity;
    const tb = Math.min(14, Math.max(3, bd / 140));
    const f = (1 - Math.exp(-k * tb)) / k;
    b.tube(this.tubeN++, _p);
    const tx = best.ax - o.x, tz = best.az - o.z;
    const ty = Number.isFinite(best.ay) ? best.ay + 12 : this.groundAt(tx, tz) + 12;
    const vx = (tx - _p.x) / f, vz = (tz - _p.z) / f;
    const vy = (ty - _p.y + (g * tb) / k) / f - g / k;
    this.setShell(i, _p, vx, vy, vz, k, tb, PAT.PEONY, GOLD, WHITE, 1, F_FACTORY);
    this.factory = { ignite: () => void chain.ignite(site as Parameters<typeof chain.ignite>[0]) };
  }

  private freeSlot(): number {
    for (let j = 0; j < CAP; j++) if (!this.live[j]) return j;
    return -1;
  }

  private launchChaos(): void {
    const b = this.barge;
    if (!b) return;
    const i = this.freeSlot();
    if (i < 0) return;
    const g = FW.heights.gravity;
    const a = Math.random() * Math.PI * 2;
    const c1 = Math.floor(Math.random() * COLORS.length);
    const c2 = (c1 + 3) % COLORS.length;
    const pats = [PAT.PEONY, PAT.CRACKLE, PAT.STROBE, PAT.CHRYS, PAT.PALM, PAT.SALUTE, PAT.WILLOW, PAT.CROSSETTE];
    const pat = pats[Math.floor(Math.random() * pats.length)];
    b.tube(this.tubeN++, _p);
    _p.x += (Math.random() - 0.5) * 4;
    _p.z += (Math.random() - 0.5) * 8;
    if (Math.random() < FW.barge.flatShare) {
      // FLAT: skims the water toward the shore / the city at 20–60 m and bursts on whatever it meets
      const k = 0.15;
      const tb = 2.5 + Math.random() * 2.5;
      const f = (1 - Math.exp(-k * tb)) / k;
      const h = 20 + Math.random() * 40;
      const vy = (h - 2 + (g * tb) / k) / f - g / k;
      const vh = 90 + Math.random() * 80;
      this.setShell(i, _p, Math.sin(a) * vh, vy, Math.cos(a) * vh, k, tb, pat, c1, c2, 0.75, F_FLAT);
    } else {
      const k = FW.heights.k;
      const h = 30 + Math.random() * 220;
      const tb = riseTime(h, k, g);
      const vy = (g / k) * (Math.exp(k * tb) - 1);
      const vh = 15 + Math.random() * 90;
      this.setShell(i, _p, Math.sin(a) * vh, vy, Math.cos(a) * vh, k, tb, pat, c1, c2, 0.9, 0);
    }
  }

  private blowBargeNow(): void {
    const b = this.barge;
    if (!b || this.chaosBlew) return;
    this.chaosBlew = true;
    const bp = b.pos;
    _p.set(bp.x, bp.y + 3, bp.z);
    const fx = this.ctx.fx;
    fx.blast?.({ position: _p, tier: 'huge', radius: 45, sourceRef: b, source: 'fireworks.barge' });
    // the magazine: a white flash over the lake and a ring of every colour
    this.burster?.flash(_p, COLORS[WHITE], 160, 14, this.kit!.time);
    this.kit?.flash(_p.x, _p.y + 20, _p.z, FW.lights.peak * 3, 1.4, FW.lights.distance * 1.5, 0, 1, 0.9, 0.75);
    for (let c = 0; c < 4; c++) {
      _a.set(0, 0, 0);
      this.budgetBurst(PAT.PEONY, _p, _a, c * 2, c * 2 + 1, 0.8, 0);
    }
    _v.set(0, 6, 0);
    fx.debrisBurst?.({ position: _p, velocity: _v, count: 40, size: 1.4, kind: 'metal' });
    fx.debrisBurst?.({ position: _p, velocity: _v, count: 24, size: 1, kind: 'panel' });
    _v.set(0, 0, 0);
    _a.set(bp.x, b.waterY + 0.2, bp.z);
    fx.fuelFire?.({ position: _a, velocity: _v, size: 9, duration: 50, onWater: b.waterY > this.groundAt(bp.x, bp.z) + 1 });
    this.ctx.events.emit('bigMoment', { position: _p.clone(), score: 2.6, kind: 'fireworksBarge', radius: 45 });
    b.startSink();
  }

  // ─────────────────────────────── bursts ───────────────────────────────
  /** Write a burst within the star budget. Returns the stars written. */
  private budgetBurst(pat: number, P: THREE.Vector3, V: THREE.Vector3, c1: number, c2: number, big: number, flags: number): number {
    const kit = this.kit!, bu = this.burster!;
    const now = kit.time;
    // trails + heads + flashes are not tracked: keep 15 % headroom for them
    const room = Math.floor(this.poolCap * 0.85 - this.liveStars(now));
    let n = 0;
    if (pat !== PAT.SALUTE || room > 30) {
      bu.burst(flags & F_LAST ? PAT.WORD : pat, P, V, c1, c2, this.share(), big, room, now);
      n = bu.count;
      if (n > 0) {
        this.recDeath[this.recI] = now + bu.life;
        this.recCount[this.recI] = n;
        this.recI = (this.recI + 1) % REC;
        this.starsWritten += n;
      }
    }
    return n;
  }

  private burst(i: number, P: THREE.Vector3, V: THREE.Vector3): void {
    const kit = this.kit!, bu = this.burster!;
    const now = kit.time;
    const pat = this.pat[i];
    const flags = this.flags[i];
    const big = this.big[i];
    const salute = pat === PAT.SALUTE;
    const col = COLORS[flags & F_LAST ? GOLD : this.c1[i]] ?? COLORS[0];
    this.bursts++;
    this.budgetBurst(pat, P, V, this.c1[i], this.c2[i], big, flags);
    // the core flash + a coloured pooled light (the lake, the towers and your plane take the colour)
    bu.flash(P, salute ? COLORS[WHITE] : col, (salute ? 70 : 42) * big, salute ? 14 : 8, now);
    if (this.lightTok >= 1 || salute) {
      this.lightTok = Math.max(0, this.lightTok - 1);
      const L = FW.lights;
      const m = Math.max(col[0], col[1], col[2], 1e-3);
      const r = salute ? 1 : 0.3 + 0.7 * (col[0] / m), g = salute ? 0.97 : 0.3 + 0.7 * (col[1] / m), b = salute ? 0.92 : 0.3 + 0.7 * (col[2] / m);
      kit.flash(P.x, P.y, P.z, L.peak * big * (salute ? 2 : 1), L.decay, L.distance, 0, r, g, b);
    }
    // reflection streak on the water under it
    const b = this.barge;
    if (FW.water.streaks && !this.low && b && P.y - b.waterY > 20) {
      const w = this.waterAt(P.x, P.z) ?? (len2(P.x - b.pos.x, P.z - b.pos.z) < 400 && b.waterY > this.groundAt(P.x, P.z) + 0.5 ? b.waterY : null);
      const cam = this.ctx.engine.camera.position;
      const hc = cam.y - (w ?? 0), hb = P.y - (w ?? 0);
      if (w !== null && hc > 0.5) {
        const f = hc / (hc + hb);
        const mx = cam.x + (P.x - cam.x) * f, mz = cam.z + (P.z - cam.z) * f;
        let dx = cam.x - P.x, dz = cam.z - P.z;
        const dl = Math.max(1e-3, len2(dx, dz));
        dx /= dl;
        dz /= dl;
        if (this.waterAt(mx, mz) !== null || len2(mx - b.pos.x, mz - b.pos.z) < 600) bu.streak(mx, w + 0.25, mz, dx, dz, salute ? COLORS[WHITE] : col, FW.water.life, now + 0.02);
      }
    }
    // a puff of smoke hangs where it burst (the show's smoke ceiling builds itself)
    if (FW.smoke.puffs && !this.low) {
      const s = this.s;
      s.reset();
      s.pos(P);
      s.vx = V.x * 0.1;
      s.vy = V.y * 0.1;
      s.vz = V.z * 0.1;
      s.air(0.4, kit.wind, 0.15);
      s.life = 26 + Math.random() * 10;
      s.size0 = 14 * big;
      s.size1 = 48 * big;
      s.rot = Math.random() * 6.28;
      s.spin = (Math.random() - 0.5) * 0.05;
      s.cell = CELL.BILLOW;
      s.ramp = RAMP.SMOKE_LIGHT;
      s.heat = 0;
      s.tint(0.7, 0.68, 0.72, 0.22);
      kit.main.emit(s, now);
    }
    // sound
    const au = this.ctx.audio.cineFireworks;
    if (au && this.ctx.audio.unlocked) {
      au.boom(P, salute ? 1.6 : big, salute);
      if (pat === PAT.CRACKLE) au.crackle(P, 36, 1.2, FW.patterns.life.crackle * 0.8);
      else if (pat === PAT.STROBE || pat === PAT.WILLOW) au.crackle(P, 14, 2, 0.4);
    }
    // the beach crowd cheers the salutes / the big ones
    if ((salute || big >= 1.25) && now > this.cheerT) {
      this.cheerT = now + 2.5;
      try {
        this.ctx.npcs.cheerAway?.(P, 60, 3, 3500);
      } catch {
        /* C04 optional */
      }
    }
    // remember it for planes flying through
    const k = this.rbI;
    this.rbX[k] = P.x;
    this.rbY[k] = P.y;
    this.rbZ[k] = P.z;
    this.rbT[k] = now;
    this.rbV[k] = FW.patterns.speed * Math.sqrt(big);
    this.rbHit[k] = 0;
    this.rbI = (k + 1) % RECENT;
    if (flags & F_FACTORY && this.factory) {
      const f = this.factory;
      this.factory = null;
      try {
        f.ignite();
      } catch {
        /* S07 gone */
      }
      this.ctx.events.emit('toast', { text: '🎆 a stray shell landed in the fireworks factory…', ms: 2600 });
    }
  }

  /** A flat / stray shell met something: a small F01 blast + scorch where it hit. */
  private impact(i: number, P: THREE.Vector3, N: THREE.Vector3, water: boolean): void {
    _v.set(0, 0, 0);
    this.burst(i, P, _v);
    if (this.blastTok >= 1) {
      this.blastTok -= 1;
      const fx = this.ctx.fx;
      if (water) fx.splash?.({ position: P, velocity: _v.set(0, 8, 0), size: 2 });
      else {
        fx.blast?.({ position: P, tier: 'small', radius: 5, sourceRef: this.barge, source: 'fireworks.stray', chunks: false, fires: false, shock: false });
        fx.scorch?.(P, N, 3 + Math.random() * 2);
      }
    }
  }

  // ─────────────────────────────── per frame ───────────────────────────────
  update(dt: number): void {
    if (!this.pool) {
      if (this.state === 'idle') return;
      if (!this.ensure()) return;
    }
    const kit = this.kit!, bu = this.burster!;
    const now = kit.time;
    bu.setView(this.ctx.engine.camera);
    this.lightTok = Math.min(3, this.lightTok + FW.lights.perSecond * dt);
    this.blastTok = Math.min(4, this.blastTok + 4 * dt);
    this.barge?.update(dt);

    if (this.state === 'show' || this.state === 'finale') {
      this.t += dt;
      // the body's rate wanders (seeded)
      this.bodyT -= dt;
      if (this.bodyT <= 0) {
        this.bodyT = 2;
        this.bodyRate = this.rng.range(FW.program.bodyMin, FW.program.bodyMax);
      }
      const r = this.rate();
      if (r < 0) {
        // the very last shell of a full show writes in the sky
        if (this.program === 'show' && !this.wordSent && this.barge) {
          this.wordSent = true;
          const h = 240;
          const i = this.launch(PAT.PEONY, GOLD, WHITE, 1.3, h, 0, 0, F_LAST | F_WHISTLE, FW.heights.k);
          void i;
        }
        this.state = 'ending';
        this.endT = 0;
      } else {
        this.acc += r * dt;
        let guard = 0;
        while (this.acc >= 1 && guard++ < 8) {
          this.acc -= 1;
          this.launchProgram();
        }
      }
    } else if (this.state === 'chaos') {
      this.chaosT += dt;
      const S = Math.max(1, FW.barge.chaosSeconds);
      if (this.chaosT < S) {
        this.chaosAcc += (this.chaosLeft / Math.max(0.1, S - this.chaosT + dt)) * dt;
        let guard = 0;
        while (this.chaosAcc >= 1 && this.chaosLeft > 0 && guard++ < 24) {
          this.chaosAcc -= 1;
          this.chaosLeft--;
          this.launchChaos();
        }
        // racks cooking off on deck
        if (Math.random() < dt * 3 && this.barge) {
          const bp = this.barge.pos;
          _p.set(bp.x + (Math.random() - 0.5) * 10, bp.y + 3, bp.z + (Math.random() - 0.5) * 26);
          _n.set(0, 1, 0);
          this.ctx.fx.sparks(_p, _n, 2);
        }
      } else if (!this.chaosBlew) {
        this.blowBargeNow();
        this.state = 'ending';
        this.endT = 0;
      }
    } else if (this.state === 'ending') {
      this.endT += dt;
      if (this.nLive === 0 && this.endT > 6) this.finish();
    }

    if (this.nLive > 0) this.stepShells(now);
    if (this.ctx.game.mode === 'plane') this.planeCheck(now);
    this.pool!.update(now);
  }

  private stepShells(now: number): void {
    const bu = this.burster!;
    const trailDt = this.low ? 1 / 12 : 1 / 30;
    for (let i = 0; i < CAP; i++) {
      if (!this.live[i]) continue;
      const age = now - this.t0[i];
      const tb = this.tb[i];
      const flat = (this.flags[i] & F_FLAT) !== 0;
      if (age >= tb) {
        this.shellAt(i, tb, _p, _v);
        this.kill(i);
        this.burst(i, _p, _v);
        continue;
      }
      if (now >= this.trailT[i]) {
        this.trailT[i] = now + trailDt;
        this.shellAt(i, Math.max(0, age), _p, _v);
        bu.trail(_p.x, _p.y, _p.z, _v.x, _v.y, _v.z, now, this.big[i] > 1.2 || flat);
      }
      // flat / stray shells hit things (20 Hz segment checks)
      if ((flat || this.flags[i] & F_FACTORY) && now - this.chkT[i] >= 0.05) {
        this.chkT[i] = now;
        this.shellAt(i, age, _p, null);
        _a.set(this.cx[i], this.cy[i], this.cz[i]);
        _dir.subVectors(_p, _a);
        const len = _dir.length();
        if (len > 0.01) {
          _dir.multiplyScalar(1 / len);
          let hit = false;
          try {
            const h = this.ctx.physics.raycast(_a, _dir, len);
            if (h) {
              _b.copy(_a).addScaledVector(_dir, h.toi);
              _n.copy(_dir).multiplyScalar(-1);
              this.kill(i);
              this.impact(i, _b, _n, false);
              hit = true;
            }
          } catch {
            /* physics busy */
          }
          if (!hit) {
            const gy = this.groundAt(_p.x, _p.z);
            const w = this.waterAt(_p.x, _p.z);
            const floor = Math.max(gy, w ?? -1e9);
            if (_p.y <= floor + 0.5 && age > 0.4) {
              _p.y = floor + 0.5;
              _n.set(0, 1, 0);
              this.kill(i);
              this.impact(i, _p, _n, w !== null && w >= gy);
              hit = true;
            }
          }
          if (hit) continue;
        }
        this.cx[i] = _p.x;
        this.cy[i] = _p.y;
        this.cz[i] = _p.z;
      }
    }
  }

  private kill(i: number): void {
    if (!this.live[i]) return;
    this.live[i] = 0;
    this.nLive--;
  }

  /** Planes flying through a burst: sparks over the airframe + a small D01 'fire' hit (once per burst). */
  private planeCheck(now: number): void {
    const me = playerPose(this.ctx).position;
    const R = FW.plane.radius;
    const k = FW.patterns.drag;
    for (let j = 0; j < RECENT; j++) {
      const age = now - this.rbT[j];
      if (this.rbHit[j] || age < 0 || age > 1.6) continue;
      const d = len3(me.x - this.rbX[j], me.y - this.rbY[j], me.z - this.rbZ[j]);
      const shell = (this.rbV[j] / k) * (1 - Math.exp(-k * age));
      if (d > R && Math.abs(d - shell) > R) continue;
      this.rbHit[j] = 1;
      this.hitsOnPlane++;
      _n.set(me.x - this.rbX[j], me.y - this.rbY[j], me.z - this.rbZ[j]);
      if (_n.lengthSq() < 1e-6) _n.set(0, 1, 0);
      _n.normalize();
      _p.copy(me);
      this.ctx.fx.sparks(_p, _n, 2.5);
      _a.copy(_p).addScaledVector(_n, -2);
      this.ctx.fx.sparks(_a, _n, 1.5);
      this.ctx.cameraRig.shake(0.25, 0.35);
      try {
        this.ctx.damage?.apply({ position: _p, radius: 4, impulse: 0, kind: 'fire', damage: FW.plane.damage, source: 'fireworks', sourceRef: this.barge, push: false, falloff: 'none' });
      } catch {
        /* D01 optional */
      }
    }
  }

  private finish(): void {
    this.state = 'idle';
    const b = this.barge;
    if (!b) return;
    // the smoke ceiling: a low, wide layer over the water lit by the city (F10)
    if (FW.smoke.ceiling && !this.low && this.program === 'show') {
      _p.set(b.pos.x, b.waterY, b.pos.z);
      this.ctx.fx.plume?.({ position: _p, kind: 'smoke', height: 300, width: 900, life: 240, glow: 0.05, source: 'fireworks' });
    }
    this.ctx.events.emit('fireworks', { state: 'end', position: b.pos.clone() });
  }

  // ─────────────────────────────── misc ───────────────────────────────
  private shift(dx: number, dz: number): void {
    for (let i = 0; i < CAP; i++) {
      this.ax[i] -= dx;
      this.az[i] -= dz;
      this.cx[i] -= dx;
      this.cz[i] -= dz;
    }
    for (let j = 0; j < RECENT; j++) {
      this.rbX[j] -= dx;
      this.rbZ[j] -= dz;
    }
    this.barge?.shift(dx, dz);
  }

  get shellsLive(): number {
    return this.nLive;
  }

  /** ABSOLUTE barge position (or null). */
  bargeAbs(): { x: number; z: number } | null {
    const b = this.barge;
    if (!b?.placed) return null;
    const o = this.ctx.origin.offset;
    return { x: b.pos.x + o.x, z: b.pos.z + o.z };
  }

  info(): Record<string, unknown> {
    const now = this.kit?.time ?? 0;
    const at = this.bargeAbs();
    return {
      state: this.state,
      program: this.program,
      t: Math.round(this.t * 10) / 10,
      shellsLive: this.nLive,
      bargeHp: Math.round(this.barge?.hp ?? 0),
      barge: at ? { x: Math.round(at.x), z: Math.round(at.z), sinking: (this.barge?.sink ?? -1) >= 0 } : null,
      launched: this.launched,
      bursts: this.bursts,
      stars: Math.round(this.liveStars(now)),
      poolCap: this.poolCap,
      planeHits: this.hitsOnPlane,
      chaosLeft: this.state === 'chaos' ? this.chaosLeft : 0,
    };
  }

  patternNames(): string[] {
    return PAT_NAMES;
  }

  dispose(): void {
    for (const off of this.offs) off();
    this.offs.length = 0;
    this.barge?.dispose();
    this.barge = null;
    if (this.pool) {
      this.pool.mesh.removeFromParent();
      this.pool.dispose();
      this.pool = null;
    }
  }
}
