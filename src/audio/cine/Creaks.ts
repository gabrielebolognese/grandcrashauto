import { CONFIG } from '../../config';
import type { GameContext } from '../../game/contracts';
import type { SfxBank } from '../bakes';
import { farCutoff, type CreakMat, type Held, type Sfx } from '../Sfx';
import { setSmooth, type Listener, type Vec3Like } from '../Voices';
import { CINE } from './config';
import { len2, len3 } from '../../npc/nogc';

const rnd = (a: number, b: number) => a + Math.random() * (b - a);
const clamp = (v: number, a: number, b: number) => (v < a ? a : v > b ? b : v);

/** W04 giant model → material (src/terrain/giants/models.ts; models other lanes register sound like stone). */
const GIANT_MAT: Record<string, CreakMat> = { titanTree: 'wood', neonTitan: 'wood', parasol: 'soft', colossus: 'crystal', ribGiant: 'bone', sentinel: 'stone', berg: 'ice', monolith: 'concrete' };
/** Giants whose canopy carries a town: a glass shower when they come down. */
const CANOPY_TOWN: Record<string, boolean> = { titanTree: true, neonTitan: true };
/** D03 structure kind → material. */
const STRUCT_MAT: Record<string, CreakMat> = { tower: 'concrete', building: 'concrete', bridge: 'metal', pylon: 'metal', crane: 'metal', tree: 'wood', wonder: 'stone', misc: 'concrete', ice: 'ice' }; // T6 hook (T6-N05-b): thin ice ridges / through groan as 'ice'
const MATS: readonly CreakMat[] = ['wood', 'stone', 'concrete', 'metal', 'soft', 'crystal', 'bone', 'ice'];

/**
 * Groan voicing per material: stick-slip rate range (Hz: each saw cycle is one "tick" of the creak), two body
 * resonances (Hz, scaled down with size) and their Qs, the saw share, the grinding (brown noise) share, the fibre-pop
 * share and band.
 */
interface Voicing {
  slip: [number, number];
  res: [number, number];
  q: [number, number];
  tonal: number;
  grind: number;
  pops: number;
  popHz: number;
}
const VOICING: Record<CreakMat, Voicing> = {
  wood: { slip: [14, 48], res: [210, 520], q: [9, 6], tonal: 1, grind: 0.25, pops: 1, popHz: 1700 },
  bone: { slip: [16, 52], res: [260, 640], q: [8, 6], tonal: 0.8, grind: 0.3, pops: 1, popHz: 2400 },
  soft: { slip: [6, 18], res: [130, 280], q: [4, 3], tonal: 0.7, grind: 0.5, pops: 0.2, popHz: 900 },
  metal: { slip: [30, 110], res: [330, 780], q: [14, 10], tonal: 1.2, grind: 0.15, pops: 0.5, popHz: 3200 },
  stone: { slip: [7, 22], res: [120, 300], q: [3, 2.5], tonal: 0.35, grind: 1, pops: 0.7, popHz: 2300 },
  concrete: { slip: [8, 26], res: [140, 340], q: [4, 3], tonal: 0.45, grind: 0.9, pops: 0.8, popHz: 2000 },
  crystal: { slip: [20, 70], res: [600, 1500], q: [16, 12], tonal: 0.8, grind: 0.2, pops: 1, popHz: 3600 },
  ice: { slip: [12, 40], res: [380, 900], q: [10, 8], tonal: 0.6, grind: 0.5, pops: 1, popHz: 3000 },
};

/** Fraction of the height where the crown's air roar sits. */
const U_CROWN = 0.82;
/** The rod never tips past this (rad): T3's giants land at θ ≈ 1.45–1.54 on flat ground. */
const TH_MAX = 1.53;
const MAXF = 6;
const QCAP = 64;
const K_CRACK = 0;
const K_GRAIN = 1;
const K_SUB = 2;
const K_TAIL = 3;
const K_BOOM = 4;

/** A rigid rod hinged at its base (W04 fell.ts / D03's Toppler): θ'' = (3g / 2L)·sin θ. */
class Rod {
  t = 0;
  th = 0;
  om = 0;
  set(th: number, om: number): void {
    this.t = 0;
    this.th = th;
    this.om = om;
  }
  /** Forward only (a listener racing away from the sound must never rewind it). k = 1.5 g / L. ≤ 240 sub-steps. */
  advance(to: number, k: number): void {
    const span = to - this.t;
    if (span <= 1e-6) return;
    const n = Math.min(240, Math.max(1, Math.ceil(span * 120)));
    const h = span / n;
    for (let i = 0; i < n; i++) {
      this.om += k * Math.sin(this.th) * h;
      this.th += this.om * h;
      if (this.th > TH_MAX) this.th = TH_MAX;
    }
    this.t = to;
  }
}

interface GroanVoice {
  h: Held;
  a: OscillatorNode;
  b: OscillatorNode;
  bp1: BiquadFilterNode;
  grind: GainNode;
  pop: GainNode;
  env: GainNode;
  lp: BiquadFilterNode;
}

interface RoarVoice {
  h: Held;
  s0: AudioBufferSourceNode;
  s1: AudioBufferSourceNode;
  s2: AudioBufferSourceNode | null;
  bp: BiquadFilterNode;
  gR: GainNode;
  lpB: BiquadFilterNode;
  gB: GainNode;
  hp: BiquadFilterNode | null;
  gL: GainNode | null;
  lfoG: GainNode | null;
  lp: BiquadFilterNode;
}

/** One falling structure (or a groan-only tower), LOCAL coordinates (shifted on 'originShift'). */
class Fall {
  live = false;
  gen = 0;
  /** 0 W04 giant · 1 D03 topple · 2 groan only (D02 tower, D03 drop, tests) */
  src: 0 | 1 | 2 = 0;
  id = '';
  mat: CreakMat = 'wood';
  canopy = false;
  bx = 0;
  by = 0;
  bz = 0;
  /** Horizontal fall direction; 0, 0 = unknown (D03: the impact tells it). */
  dirX = 0;
  dirZ = 0;
  L = 100;
  sz = 0;
  ref = 30;
  maxD = 3000;
  t0 = 0;
  k = 0.1;
  readonly truth = new Rod();
  readonly rb = new Rod();
  readonly rc = new Rod();
  heard = false;
  landT = -1;
  capT = -1;
  selfLand = false;
  groan: GroanVoice | null = null;
  roar: RoarVoice | null = null;
  schedUntil = 0;
  lastDist = -1;
  w = 0;
  boomed = false;
  /** Groan-only: seconds of groan (src 2). */
  dur = 0;
}

export interface CreakStats {
  falls: number;
  cracks: number;
  groans: number;
  roars: number;
  impacts: number;
  grains: number;
  subs: number;
  tails: number;
  booms: number;
  birds: number;
  dropped: number;
}

/**
 * F11 slice 4 · creaks & giant falls (T3 ask: W04 'giantFall' / 'giantImpact'; also D03 'collapse.fall' / 'impact' /
 * 'boom' and D02 'citydamage.collapse').
 * - The base gives way: a crack heard d / 343 s after it is seen (wood splinters in an accelerating run, stone fractures
 *   and grinds, a giant mushroom rips, steel shears), and the birds around you burst out and fall silent.
 * - The lean: a held groan at the base: stick-slip saws through the trunk's body resonances, grinding, fibre pops,
 *   creaks coming faster and longer as the strain grows. RETARDED TIME: the groan you hear is the rod as it was when
 *   that sound left the base (a giant 5 km away groans 15 s behind what you see; fly toward it and you catch up).
 * - The crown: a held air roar riding the retarded crown position (band noise + brown whoom + a leaf storm for trees),
 *   by crown speed, Doppler from the closing speed. The tallest titans' crowns sweep past ~290 m/s: the air cracks.
 * - The landing rolls along the trunk: 3–7 impact grains from the base to the crown, each heard when the wave from ITS
 *   point arrives (stand at the base of a 3 km titan: the impact runs away from you for 8 s), the sub layer (55 → 24 Hz +
 *   brown rumble) from the nearest point, a camera ground roll, a debris tail (a glass shower from canopy towns).
 *   Seen but not yet heard: the ambience holds its breath (the silence beat) until the first grain arrives.
 * Everything waits on a wavefront (c × age ≥ distance to the listener NOW): a listener flying toward a fall meets its
 * sound sooner. Allocation-free per frame: fall slots and the queue are preallocated (typed arrays).
 */
export class CreakSounds {
  readonly stats: CreakStats = { falls: 0, cracks: 0, groans: 0, roars: 0, impacts: 0, grains: 0, subs: 0, tails: 0, booms: 0, birds: 0, dropped: 0 };
  /** Game seconds (the falls and the sound both slow down in slow motion). */
  private time = 0;
  private readonly falls: Fall[] = Array.from({ length: MAXF }, () => new Fall());
  // the wavefront queue (LOCAL)
  private readonly qx = new Float32Array(QCAP);
  private readonly qy = new Float32Array(QCAP);
  private readonly qz = new Float32Array(QCAP);
  private readonly qt = new Float64Array(QCAP);
  private readonly qk = new Uint8Array(QCAP);
  private readonly qm = new Uint8Array(QCAP);
  private readonly qsz = new Float32Array(QCAP);
  private readonly qlv = new Float32Array(QCAP);
  private readonly qref = new Float32Array(QCAP);
  private readonly qmax = new Float32Array(QCAP);
  /** K_CRACK: fall slot · K_GRAIN: 1 = the first (nearest) grain · K_TAIL: 1 = canopy town · K_SUB: seconds */
  private readonly qa = new Float32Array(QCAP);
  private readonly qg = new Int32Array(QCAP);
  private readonly qd0 = new Float32Array(QCAP);
  private qn = 0;
  private birdsUntil = -1;
  private birdsT = -100;
  /** D03 / D02 events (a bridge chain topples in 20 pieces): a token bucket, 2.5 / s, burst 4. Giants are exempt. */
  private tokens = 4;
  private readonly p = { x: 0, y: 0, z: 0 };

  constructor(
    private ctx: GameContext,
    private ac: AudioContext,
    private sfx: Sfx,
    private listener: Listener,
    private bank: SfxBank,
  ) {}

  // ─────────────────────────────── events ───────────────────────────────
  /** W04: a giant starts to fall (base LOCAL, height, horizontal direction). Dominoes: struck by a fall in progress. */
  onGiantFall(e: { id: string; kind: string; position: Vec3Like; height: number; dirX: number; dirZ: number }): void {
    if (!CINE.creaks.enabled) return;
    const L = Math.max(20, e.height || 0);
    let kick = 1;
    for (const f of this.falls) {
      if (!f.live || f.src !== 0 || f.landT >= 0) continue;
      const rx = e.position.x - f.bx;
      const rz = e.position.z - f.bz;
      const along = rx * f.dirX + rz * f.dirZ;
      if (along > 0 && along < f.L * 1.05 && Math.abs(rx * f.dirZ - rz * f.dirX) < 0.25 * f.L + 300) {
        kick = 1 + Math.min(2, f.truth.om * 25); // the same kick W04 gives a struck giant
        break;
      }
    }
    const F = CONFIG.terrain.giants.fall;
    this.start(0, e.id, GIANT_MAT[e.kind] ?? 'stone', e.position, e.dirX, e.dirZ, L, F.theta0, F.omega0 * kick, 9.81 * F.gravityMul, CANOPY_TOWN[e.kind] ?? false, 0);
  }

  /** W04: a felled giant hit the ground (mid-trunk, LOCAL) or shattered (its base). */
  onGiantImpact(e: { position: Vec3Like; length: number; energy: number }): void {
    if (!CINE.creaks.enabled) return;
    let best: Fall | null = null;
    let bd = Infinity;
    for (const f of this.falls) {
      if (!f.live || f.src !== 0 || f.landT >= 0) continue;
      const d = len2(e.position.x - f.bx, e.position.z - f.bz);
      if (d < 0.8 * f.L + 60 && d < bd) {
        bd = d;
        best = f;
      }
    }
    if (best) {
      this.land(best, e.position);
      return;
    }
    // no fall before it: a shatter (crystal / bone / ice) or a fall that began before the sound started
    let mat: CreakMat = 'stone';
    let canopy = false;
    try {
      const near = this.ctx.terrain?.giants?.near(e.position.x, e.position.z, Math.max(200, (e.length || 100) * 0.3));
      const g = near?.find((x) => x.state === 'shattered') ?? near?.[0];
      if (g) {
        mat = GIANT_MAT[g.kind] ?? 'stone';
        canopy = CANOPY_TOWN[g.kind] ?? false;
      }
    } catch {
      /* terrain without giants */
    }
    this.impactAt(e.position, mat, Math.max(20, e.length || 100), canopy);
  }

  /** D03: a block starts to topple (pivot LOCAL, height) or to drop. No direction: the impact tells it. */
  onCollapseFall(e: { position: Vec3Like; height: number; kind: string; mode: string }): void {
    if (!CINE.creaks.enabled || this.nearGiant(e.position) || !this.token()) return;
    const mat = STRUCT_MAT[e.kind] ?? 'concrete';
    const L = Math.max(4, e.height || 0);
    if (e.mode === 'drop') {
      this.start(2, '', mat, e.position, 0, 0, L, 0, 0, 9.81, false, 1.2 + L / 50);
      return;
    }
    this.start(1, '', mat, e.position, 0, 0, L, 0.07, 0.08, 9.81, false, 0);
  }

  /** D03: a falling block hit the ground ('stump' = it slammed onto its own stump first). */
  onCollapseImpact(e: { position: Vec3Like; energy: number; size: number; kind: string }): void {
    if (!CINE.creaks.enabled || this.nearGiant(e.position)) return;
    const size = Math.max(3, e.size || 0);
    if (e.kind === 'stump') {
      if (!this.token()) return;
      const sz = sizeK(size * 4);
      this.push(K_GRAIN, e.position.x, e.position.y, e.position.z, 'concrete', sz, CINE.creaks.impact * 0.55, refOf(size * 4), maxOf(size * 4), 0);
      return;
    }
    let best: Fall | null = null;
    let bd = Infinity;
    for (const f of this.falls) {
      if (!f.live || f.src === 0 || f.landT >= 0) continue;
      const d = len2(e.position.x - f.bx, e.position.z - f.bz);
      if (d < 1.3 * f.L + 10 && d < bd) {
        bd = d;
        best = f;
      }
    }
    if (best) this.land(best, e.position);
    else if (this.token()) this.impactAt(e.position, STRUCT_MAT[e.kind] ?? 'concrete', size, false);
  }

  /** D03: a falling tip broke the sound barrier. */
  onCollapseBoom(e: { position: Vec3Like; speed: number }): void {
    if (!CINE.creaks.enabled) return;
    this.push(K_BOOM, e.position.x, e.position.y, e.position.z, 'concrete', 0.6, clamp((e.speed || 343) / 343, 0.6, 1.3), 60, CONFIG.audio.farMaxDistance, 0);
  }

  /** D02: a city tower starts down: it groans as it goes (the rumble / crush / down booms are D02's own events). */
  onTowerGroan(pos: Vec3Like, height: number): void {
    if (!CINE.creaks.enabled || !this.token()) return;
    const L = Math.max(10, height || 0);
    this.start(2, '', Math.random() < 0.35 ? 'metal' : 'concrete', pos, 0, 0, L, 0, 0, 9.81, false, 2.5 + L / 35);
  }

  // T7 hook (SH03-b): SH03 'shipGroan': a hull girder working at a joint: a held steel groan (k 0..1 = how near the
  // break: longer and bigger), sized by the hull length (m), waiting for its wavefront like every creak
  onShipGroan(pos: Vec3Like, k: number, length: number): void {
    if (!CINE.creaks.enabled || !this.token()) return;
    const kk = clamp(k || 0, 0, 1);
    this.start(2, '', 'metal', pos, 0, 0, Math.max(30, (length || 150) * (0.5 + 0.5 * kk)), 0, 0, 9.81, false, 1.6 + 2.8 * kk);
  }

  // ─────────────────────────────── frame ───────────────────────────────
  update(now: number, dt: number, rdt: number): void {
    this.time += dt;
    this.tokens = Math.min(4, this.tokens + rdt * 2.5);
    for (const f of this.falls) if (f.live) this.stepFall(f, now, rdt);
    this.runQueue(now);
  }

  /** Ambience × this (Audio.applyMix): the silence beat of a far landing, the hush after a near crack. */
  ambienceK(): number {
    const C = CINE.creaks;
    if (!C.enabled) return 1;
    let k = 1;
    if (this.time < this.birdsUntil) k = Math.min(k, C.birdsHush);
    for (let i = 0; i < this.qn; i++) {
      if (this.qk[i] !== K_GRAIN || this.qa[i] !== 1 || this.qd0[i] < C.hushMin) continue;
      if (this.time - this.qt[i] < C.hushMax) k = Math.min(k, C.hush);
    }
    return k;
  }

  /** Floating origin: fall bases and queued wavefronts are LOCAL (held voices move in Sfx.shiftHeld). */
  shift(dx: number, dz: number): void {
    for (const f of this.falls) {
      f.bx -= dx;
      f.bz -= dz;
    }
    for (let i = 0; i < this.qn; i++) {
      this.qx[i] -= dx;
      this.qz[i] -= dz;
    }
  }

  /** Menus / garage / title / dispose. */
  clear(): void {
    for (const f of this.falls) this.free(f, 0.3);
    this.qn = 0;
    this.birdsUntil = -1;
  }

  state(): CreakStats & { live: number; heard: number; pending: number; hush: number } {
    let live = 0;
    let heard = 0;
    for (const f of this.falls) {
      if (!f.live) continue;
      live++;
      if (f.heard) heard++;
    }
    return { ...this.stats, live, heard, pending: this.qn, hush: Math.round(this.ambienceK() * 100) / 100 };
  }

  /** `sound giant [MAT] [HEIGHT] [DIST]` / `sound topple [HEIGHT] [DIST]` / `sound creak [DIST]` (register.ts). */
  test(kind: string, mat: CreakMat | null, height: number, dist: number): string {
    const L = this.listener;
    let fx = L.fwd.x;
    let fz = L.fwd.z;
    const len = len2(fx, fz);
    if (len < 1e-4) {
      fx = 0;
      fz = -1;
    } else {
      fx /= len;
      fz /= len;
    }
    const x = L.pos.x + fx * dist;
    const z = L.pos.z + fz * dist;
    let y = L.pos.y - 1.5;
    try {
      const gy = this.ctx.world.groundHeightAt(x, z);
      if (Number.isFinite(gy)) y = gy;
    } catch {
      /* keep the camera height */
    }
    this.p.x = x;
    this.p.y = y;
    this.p.z = z;
    // falls across the view (right to left) so the crown sweeps past instead of straight at you
    const side = Math.random() < 0.5 ? 1 : -1;
    const dX = -fz * side;
    const dZ = fx * side;
    if (kind === 'creak') {
      this.start(2, '', mat ?? 'wood', this.p, 0, 0, height, 0, 0, 9.81, false, 7);
      return `a ${mat ?? 'wood'} structure groaning for 7 s, ${dist} m ahead (heard ${(dist / CONFIG.audio.speedOfSound).toFixed(1)} s late)`;
    }
    const giant = kind === 'giant';
    const m = mat ?? (giant ? 'wood' : 'concrete');
    const F = CONFIG.terrain.giants.fall;
    const f = giant
      ? this.start(0, 'test', m, this.p, dX, dZ, height, F.theta0, F.omega0, 9.81 * F.gravityMul, m === 'wood', 0)
      : this.start(1, '', m, this.p, dX, dZ, height, 0.07, 0.08, 9.81, false, 0);
    if (!f) return 'error: no free fall slot';
    f.selfLand = true;
    const T = fallTime(f.truth.th, f.truth.om, f.k);
    return `${giant ? 'giant' : 'topple'}: a ${Math.round(height)} m ${m} ${giant ? 'giant' : 'structure'} ${dist} m ahead falls sideways for ~${T.toFixed(0)} s: the crack arrives ${(dist / CONFIG.audio.speedOfSound).toFixed(1)} s late, then the groan, the crown roar, the impact rolling along the trunk (no visuals: sound only)`;
  }

  // ─────────────────────────────── falls ───────────────────────────────
  private start(src: 0 | 1 | 2, id: string, mat: CreakMat, pos: Vec3Like, dirX: number, dirZ: number, L: number, th0: number, om0: number, g: number, canopy: boolean, dur: number): Fall | null {
    let f: Fall | null = null;
    for (const s of this.falls) if (!s.live) f = s;
    if (!f) {
      // the slot heard longest ago (a landed fall still tailing, or the oldest)
      let oldest = Infinity;
      for (const s of this.falls) {
        const age = s.landT >= 0 ? s.t0 + s.landT - 1e6 : s.t0;
        if (age < oldest) {
          oldest = age;
          f = s;
        }
      }
      if (!f) return null;
      this.free(f, 0.4);
      this.stats.dropped++;
    }
    const l = len2(dirX, dirZ);
    f.live = true;
    f.gen++;
    f.src = src;
    f.id = id;
    f.mat = mat;
    f.canopy = canopy;
    f.bx = pos.x;
    f.by = pos.y;
    f.bz = pos.z;
    f.dirX = l > 1e-6 ? dirX / l : 0;
    f.dirZ = l > 1e-6 ? dirZ / l : 0;
    f.L = L;
    f.sz = sizeK(L);
    f.ref = refOf(L);
    f.maxD = maxOf(L);
    f.t0 = this.time;
    f.k = (1.5 * g) / L;
    f.truth.set(th0, om0);
    f.rb.set(th0, om0);
    f.rc.set(th0, om0);
    f.heard = false;
    f.landT = -1;
    f.capT = -1;
    f.selfLand = false;
    f.schedUntil = 0;
    f.lastDist = -1;
    f.w = 0;
    f.boomed = false;
    f.dur = dur;
    this.stats.falls++;
    // the base gives way: heard when its wave arrives (the groan starts with it)
    const C = CINE.creaks;
    const lvl = (src === 2 ? 0.55 : 1) * C.crack * C.level;
    const i = this.push(K_CRACK, pos.x, pos.y + Math.min(30, 0.05 * L), pos.z, mat, f.sz, lvl, f.ref, f.maxD, this.falls.indexOf(f));
    if (i >= 0) this.qg[i] = f.gen;
    else this.free(f, 0);
    return f.live ? f : null;
  }

  private free(f: Fall, fade: number): void {
    if (f.groan) {
      f.groan.h.stop(fade);
      f.groan = null;
    }
    if (f.roar) {
      f.roar.h.stop(fade);
      f.roar = null;
    }
    f.live = false;
  }

  private stepFall(f: Fall, now: number, rdt: number): void {
    const C = CINE.creaks;
    const c = CONFIG.audio.speedOfSound;
    const Lp = this.listener.pos;
    const T = this.time - f.t0;
    // the rod now (domino kicks, tests' own landing, the end without a landing event)
    f.truth.advance(f.landT >= 0 ? Math.min(T, f.landT) : T, f.k);
    if (f.src === 2) {
      // groan only: it ends after dur s (the stress rises over it)
      if (f.landT < 0 && T >= f.dur) f.landT = f.dur;
    } else if (f.landT < 0 && f.truth.th >= TH_MAX - 1e-3) {
      if (f.capT < 0) f.capT = T;
      if (f.selfLand) this.land(f, null);
      else if (T - f.capT > 8) {
        // no landing event (the world was restored mid-fall, the giant unloaded): let it fade
        this.free(f, 1.5);
        return;
      }
    }
    if (!f.heard) {
      if (T > 120) this.free(f, 0);
      return;
    }
    // ── the groan at the base (retarded time: the rod as it was when the sound now arriving left the base)
    const dB = len3(f.bx - Lp.x, f.by - Lp.y, f.bz - Lp.z);
    const tB = T - dB / c;
    let ended = true;
    if (tB >= 0) {
      const end = f.landT >= 0 && tB >= f.landT;
      if (!end) f.rb.advance(tB, f.k);
      if (f.groan) {
        if (f.groan.h.dead) f.groan = null;
        else if (end) {
          // cut by the landing (its crash is on its way)
          this.cut(f.groan.env.gain, now, f.src === 2 ? 0.25 : 0.06);
          f.groan.h.stop(f.src === 2 ? 0.8 : 0.25);
          f.groan = null;
        } else this.driveGroan(f, f.groan, now, dB, tB);
      }
      if (!end) ended = false;
    } else ended = false;
    // ── the crown's roar (the retarded crown position; Doppler from its closing speed)
    if (f.src !== 2 && f.L >= 40) {
      const U = U_CROWN * f.L;
      const sx = f.dirX;
      const sz = f.dirZ;
      let cx = f.bx + sx * U * Math.sin(f.rc.th);
      let cy = f.by + U * Math.cos(f.rc.th);
      let cz = f.bz + sz * U * Math.sin(f.rc.th);
      const dC0 = len3(cx - Lp.x, cy - Lp.y, cz - Lp.z);
      const tC = T - dC0 / c;
      const end = f.landT >= 0 && tC >= f.landT;
      if (tC >= 0 && !end) {
        f.rc.advance(tC, f.k);
        cx = f.bx + sx * U * Math.sin(f.rc.th);
        cy = f.by + U * Math.cos(f.rc.th);
        cz = f.bz + sz * U * Math.sin(f.rc.th);
      }
      const dC = len3(cx - Lp.x, cy - Lp.y, cz - Lp.z);
      // closing speed of the heard crown per observer second (teleports ignored) → Doppler 1 − w / c
      if (f.lastDist >= 0 && rdt > 1e-4) {
        const raw = (dC - f.lastDist) / rdt;
        if (Math.abs(raw) < 600) f.w += (raw - f.w) * Math.min(1, rdt * 5);
      }
      f.lastDist = dC;
      const v = f.rc.om * U;
      if (tC >= 0 && !end) {
        ended = false;
        if (!f.roar && v > 12 && dC < Math.min(C.groanMax, f.maxD) && this.mayHold(f)) f.roar = this.startRoar(f, cx, cy, cz);
        if (f.roar) {
          if (f.roar.h.dead) f.roar = null;
          else {
            f.roar.h.pos.set(cx, cy, cz);
            this.driveRoar(f, f.roar, v, dC);
          }
        }
        // the tallest crowns sweep faster than ~290 m/s: the air cracks around the canopy (heard as it happens)
        if (!f.boomed && f.src === 0 && f.rc.om * f.L >= C.crownBoom && f.rc.th < 1.42) {
          f.boomed = true;
          const tip = f.L * 0.95;
          this.sfx.sonicBoom(this.pt(f.bx + sx * tip * Math.sin(f.rc.th), f.by + tip * Math.cos(f.rc.th), f.bz + sz * tip * Math.sin(f.rc.th)), 1.3);
          this.stats.booms++;
        }
      } else if (end && f.roar) {
        this.cut(f.roar.gR.gain, now, 0.05);
        this.cut(f.roar.gB.gain, now, 0.08);
        f.roar.h.stop(0.3);
        f.roar = null;
      }
    }
    if (ended && f.landT >= 0 && !f.groan && !f.roar) this.free(f, 0.3);
  }

  /** Only the nearest `maxFalls` falls (by quality) hold voices; the rest are heard as one-shots only. */
  private mayHold(f: Fall): boolean {
    const cap = CINE.creaks.maxFalls[this.ctx.quality.level] ?? 2;
    let n = 0;
    for (const o of this.falls) if (o !== f && o.live && (o.groan || o.roar)) n++;
    return n < cap;
  }

  /** The landing: grains along the trunk from the base to the crown, the sub layer, the tail, the silence beat. */
  private land(f: Fall, pos: Vec3Like | null): void {
    const T = this.time - f.t0;
    f.landT = T;
    f.truth.advance(T, f.k);
    let th = f.truth.th;
    let gy = f.by;
    if (pos) {
      gy = pos.y;
      const rx = pos.x - f.bx;
      const rz = pos.z - f.bz;
      const hd = len2(rx, rz);
      if (f.dirX === 0 && f.dirZ === 0 && hd > 1) {
        // D03 tells the direction with the impact (75 % along the block)
        f.dirX = rx / hd;
        f.dirZ = rz / hd;
        th = Math.asin(clamp(hd / (0.75 * f.L), 0.3, 1));
      } else if (f.src === 0) th = Math.asin(clamp(hd / (0.55 * f.L), 0.3, 1));
    }
    this.stats.impacts++;
    this.trunk(f.bx, f.by, f.bz, f.dirX, f.dirZ, f.L, th, gy, f.mat, f.canopy);
  }

  /** A landing / shatter without a tracked fall: grains around the point, the sub, the tail. */
  private impactAt(pos: Vec3Like, mat: CreakMat, L: number, canopy: boolean): void {
    this.stats.impacts++;
    const a = Math.random() * Math.PI * 2;
    // a short "trunk" through the point: the grains still spread (a shatter bursts over its footprint)
    const half = Math.min(L * 0.25, 400);
    this.trunk(pos.x - Math.cos(a) * half, pos.y, pos.z - Math.sin(a) * half, Math.cos(a), Math.sin(a), half * 2, Math.PI / 2, pos.y, mat, canopy);
  }

  private trunk(bx: number, by: number, bz: number, dx: number, dz: number, L: number, th: number, gy: number, mat: CreakMat, canopy: boolean): void {
    const C = CINE.creaks;
    const Lp = this.listener.pos;
    const sz = sizeK(L);
    const ref = refOf(L);
    const maxD = maxOf(L);
    const G = C.grains;
    const n = Math.max(2, Math.round(L < 400 ? G[0] : L < 1500 ? G[1] : G[2]));
    const reach = L * Math.sin(th);
    // the nearest grain gets the crack on top, the sub layer and the ground roll
    let near = 0;
    let nd = Infinity;
    for (let k = 0; k < n; k++) {
      const u = 0.12 + (0.88 * k) / (n - 1);
      const d = len3(bx + dx * u * reach - Lp.x, lerp(by, gy, u / 0.55) - Lp.y, bz + dz * u * reach - Lp.z);
      if (d < nd) {
        nd = d;
        near = k;
      }
    }
    if (nd > maxD) return;
    const lvl = C.impact * C.level;
    for (let k = 0; k < n; k++) {
      const u = 0.12 + (0.88 * k) / (n - 1);
      const x = bx + dx * u * reach;
      const z = bz + dz * u * reach;
      const y = lerp(by, gy, u / 0.55) + 2;
      // the crown end lands hardest (fastest)
      this.push(K_GRAIN, x, y, z, mat, sz, lvl * (0.55 + 0.45 * u) * (k === near ? 1 : 0.8), ref, maxD, k === near ? 1 : 0);
      if (k === near) {
        const subS = 1.5 + 10 * sz * sz;
        this.push(K_SUB, x, y, z, mat, sz, C.sub * C.level * (0.4 + 0.6 * sz), ref * 1.5, maxD * 1.2, subS);
      }
    }
    const uc = 0.85;
    this.push(K_TAIL, bx + dx * uc * reach, lerp(by, gy, uc / 0.55) + 2, bz + dz * uc * reach, mat, sz, C.tail * C.level, ref, maxD, canopy ? 1 : 0);
  }

  // ─────────────────────────────── wavefront queue ───────────────────────────────
  private push(kind: number, x: number, y: number, z: number, mat: CreakMat, sz: number, level: number, ref: number, maxD: number, a: number): number {
    if (this.qn >= QCAP) {
      this.stats.dropped++;
      return -1;
    }
    const Lp = this.listener.pos;
    const d0 = len3(x - Lp.x, y - Lp.y, z - Lp.z);
    if (d0 > maxD && kind !== K_CRACK) return -1;
    const i = this.qn++;
    this.qx[i] = x;
    this.qy[i] = y;
    this.qz[i] = z;
    this.qt[i] = this.time;
    this.qk[i] = kind;
    this.qm[i] = Math.max(0, MATS.indexOf(mat));
    this.qsz[i] = sz;
    this.qlv[i] = level;
    this.qref[i] = ref;
    this.qmax[i] = maxD;
    this.qa[i] = a;
    this.qg[i] = 0;
    this.qd0[i] = d0;
    return i;
  }

  private runQueue(now: number): void {
    const c = CONFIG.audio.speedOfSound;
    const Lp = this.listener.pos;
    const maxAge = CINE.creaks.maxCap / c + 15;
    for (let i = 0; i < this.qn; ) {
      const age = this.time - this.qt[i];
      const d = len3(this.qx[i] - Lp.x, this.qy[i] - Lp.y, this.qz[i] - Lp.z);
      if (c * age < d && age < maxAge) {
        i++;
        continue;
      }
      if (age < maxAge) this.fire(i, d, now);
      // remove (swap with the last: order does not matter, each entry waits on its own wavefront)
      const j = --this.qn;
      if (i !== j) {
        this.qx[i] = this.qx[j];
        this.qy[i] = this.qy[j];
        this.qz[i] = this.qz[j];
        this.qt[i] = this.qt[j];
        this.qk[i] = this.qk[j];
        this.qm[i] = this.qm[j];
        this.qsz[i] = this.qsz[j];
        this.qlv[i] = this.qlv[j];
        this.qref[i] = this.qref[j];
        this.qmax[i] = this.qmax[j];
        this.qa[i] = this.qa[j];
        this.qg[i] = this.qg[j];
        this.qd0[i] = this.qd0[j];
      }
    }
  }

  private fire(i: number, d: number, now: number): void {
    const C = CINE.creaks;
    const mat = MATS[this.qm[i]] ?? 'stone';
    const pos = this.pt(this.qx[i], this.qy[i], this.qz[i]);
    const sz = this.qsz[i];
    const ref = this.qref[i];
    const maxD = this.qmax[i];
    switch (this.qk[i]) {
      case K_CRACK: {
        const f = this.falls[this.qa[i] | 0];
        if (!f || !f.live || f.gen !== this.qg[i]) return;
        f.heard = true;
        if (d <= maxD && this.sfx.structCrack(pos, mat, sz, this.qlv[i], ref, maxD)) this.stats.cracks++;
        if (d < Math.min(C.groanMax, maxD) && this.mayHold(f)) f.groan = this.startGroan(f, now);
        if (f.src !== 2 && sz > 0.3) this.birds(d, now);
        return;
      }
      case K_GRAIN:
        if (this.sfx.structImpact(pos, mat, sz, this.qlv[i], ref, maxD, this.qa[i] === 1)) this.stats.grains++;
        // giants only (D03 shakes its own collapses)
        if (this.qa[i] === 1 && sz > 0.5) this.groundRoll(sz, d, ref);
        return;
      case K_SUB: {
        const ph = this.ctx.quality.isMobile ? C.phoneSub : 1;
        if (this.sfx.subRumble(pos, this.qa[i], this.qlv[i] * ph, ref, maxD)) this.stats.subs++;
        return;
      }
      case K_TAIL:
        if (this.sfx.debrisTail(pos, mat, sz, 3 + 9 * sz, this.qlv[i], ref, maxD, this.qa[i] === 1 && d < 900)) this.stats.tails++;
        // a town in the canopy: car alarms wake up where the crown came down (only near enough to hear them)
        if (this.qa[i] === 1 && d < 500) {
          for (let k = 0; k < 2; k++) this.sfx.alarm(this.pt(pos.x + rnd(-60, 60), pos.y, pos.z + rnd(-60, 60)), 18, 900);
        }
        return;
      case K_BOOM:
        this.sfx.sonicBoom(pos, this.qlv[i]);
        this.stats.booms++;
        return;
    }
  }

  /** The landing's ground roll reaches the camera: a long low shake (+ the hero's camera, + a phone buzz). */
  private groundRoll(sz: number, d: number, ref: number): void {
    const C = CINE.creaks;
    const k = (C.shake * sz * ref) / (ref + 0.6 * Math.max(0, d - ref));
    if (k < 0.03) return;
    const trauma = Math.min(0.7, k);
    const dur = 1.2 + 3 * sz;
    try {
      const rig = this.ctx.cameraRig;
      if (rig.blastShake) rig.blastShake(trauma, dur, 0);
      else rig.shake(trauma, dur);
      this.ctx.hero?.shake?.(trauma);
    } catch {
      /* camera busy */
    }
    if (trauma > 0.12) this.ctx.events.emit('vibrate', { pattern: [60, 40, Math.round(120 + 300 * trauma), 60, Math.round(200 * trauma)] });
  }

  /** A near crack: the birds around you burst out of the trees, then the forest falls silent. */
  private birds(d: number, now: number): void {
    const Lp = this.listener.pos;
    if (d > 3200 || Lp.y > 220 || now - this.birdsT < 6) return;
    this.birdsT = now;
    this.birdsUntil = this.time + 5;
    if ((this.ctx.env?.nightFactor ?? 0) > 0.6) return;
    this.stats.birds++;
    const n = 2 + ((Math.random() * 3) | 0);
    for (let k = 0; k < n; k++) {
      const a = Math.random() * Math.PI * 2;
      const r = rnd(18, 70);
      const p = this.pt(Lp.x + Math.cos(a) * r, Lp.y + rnd(4, 16), Lp.z + Math.sin(a) * r);
      this.sfx.songbird(p);
    }
  }

  private token(): boolean {
    if (this.tokens < 1) {
      this.stats.dropped++;
      return false;
    }
    this.tokens -= 1;
    return true;
  }

  private nearGiant(p: Vec3Like): boolean {
    for (const f of this.falls) if (f.live && f.src === 0 && len2(p.x - f.bx, p.z - f.bz) < Math.max(200, 1.1 * f.L)) return true;
    return false;
  }

  private pt(x: number, y: number, z: number): Vec3Like {
    this.p.x = x;
    this.p.y = y;
    this.p.z = z;
    return this.p;
  }

  /** Cancel what is scheduled on a param and send it to silence. */
  private cut(p: AudioParam, now: number, tau: number): void {
    const v = Math.max(1e-4, p.value);
    p.cancelScheduledValues(now);
    p.setValueAtTime(v, now);
    p.setTargetAtTime(0, now + 0.005, tau);
  }

  // ─────────────────────────────── the groan ───────────────────────────────
  private startGroan(f: Fall, now: number): GroanVoice | null {
    const C = CINE.creaks;
    const ac = this.ac;
    const white = this.bank.white;
    const brown = this.bank.brown;
    const h = this.sfx.holdVoice('sfx', 7, this.pt(f.bx, f.by + Math.min(40, 0.08 * f.L), f.bz), { send: 0.45 + 0.3 * f.sz, ref: f.ref * 0.8, maxDist: Math.min(C.groanMax, f.maxD) });
    if (!h) return null;
    const v = h.v;
    const V = VOICING[f.mat];
    const fk = 1.25 - 0.8 * f.sz;
    const t = now + 0.01;
    const a = ac.createOscillator();
    const b = ac.createOscillator();
    a.type = 'sawtooth';
    b.type = 'sawtooth';
    a.frequency.value = V.slip[0];
    b.frequency.value = V.slip[0] * 1.019;
    b.detune.value = rnd(-15, 15);
    const mix = v.add(ac.createGain());
    mix.gain.value = 0.5 * V.tonal;
    const bp1 = v.add(ac.createBiquadFilter());
    bp1.type = 'bandpass';
    bp1.frequency.value = V.res[0] * fk;
    bp1.Q.value = V.q[0];
    const bp2 = v.add(ac.createBiquadFilter());
    bp2.type = 'bandpass';
    bp2.frequency.value = V.res[1] * fk;
    bp2.Q.value = V.q[1];
    const g2 = v.add(ac.createGain());
    g2.gain.value = 0.6;
    const env = v.add(ac.createGain());
    env.gain.value = 0;
    const lp = v.add(ac.createBiquadFilter());
    lp.type = 'lowpass';
    lp.Q.value = 0.5;
    lp.frequency.value = 9000;
    a.connect(mix);
    b.connect(mix);
    mix.connect(bp1);
    mix.connect(bp2);
    bp1.connect(env);
    bp2.connect(g2);
    g2.connect(env);
    env.connect(lp);
    lp.connect(v.out);
    v.src(a, t, t + 3600);
    v.src(b, t, t + 3600);
    // grinding (brown noise, follows the strain rate) and fibre pops (white noise spikes scheduled with the creaks)
    const grind = v.add(ac.createGain());
    grind.gain.value = 0;
    const pop = v.add(ac.createGain());
    pop.gain.value = 0;
    if (brown) {
      const s = ac.createBufferSource();
      s.buffer = brown;
      s.loop = true;
      const fl = v.add(ac.createBiquadFilter());
      fl.type = 'lowpass';
      fl.frequency.value = 260 * fk;
      fl.Q.value = 0.8;
      s.connect(fl);
      fl.connect(grind);
      grind.connect(lp);
      v.src(s, t, t + 3600, Math.random() * Math.max(0, brown.duration - 1));
    }
    if (white && V.pops > 0) {
      const s = ac.createBufferSource();
      s.buffer = white;
      s.loop = true;
      const fl = v.add(ac.createBiquadFilter());
      fl.type = 'bandpass';
      fl.frequency.value = V.popHz * (0.6 + 0.4 * fk);
      fl.Q.value = 1.2;
      s.connect(fl);
      fl.connect(pop);
      pop.connect(lp);
      v.src(s, t, t + 3600, Math.random() * Math.max(0, white.duration - 1));
    }
    this.stats.groans++;
    f.schedUntil = t;
    return { h, a, b, bp1, grind, pop, env, lp };
  }

  /** Strain from the heard rod: stress = sin θ, rate = ω / ω at landing. Creaks come faster, longer, louder with them. */
  /** tB = the heard time since the start (groan-only voices rise over their seconds). */
  private driveGroan(f: Fall, g: GroanVoice, now: number, d: number, tB: number): void {
    const C = CINE.creaks;
    const ac = this.ac;
    let stress: number;
    let rate: number;
    if (f.src === 2) {
      // groan only: the strain rises over its seconds
      const u = clamp(tB / Math.max(0.5, f.dur), 0, 1);
      stress = 0.3 + 0.7 * u;
      rate = u * u;
    } else {
      stress = Math.sin(f.rb.th);
      rate = clamp(f.rb.om / Math.sqrt(2 * f.k), 0, 1.2); // ω when it lands ≈ √(2k)
    }
    const lvl = C.groan * C.level;
    setSmooth(ac, g.grind.gain, lvl * VOICING[f.mat].grind * (0.15 + 0.85 * rate) * 0.9, 0.3, 0.02);
    setSmooth(ac, g.lp.frequency, farCutoff(d), 0.3, 0.02);
    if (f.schedUntil >= now + 0.5) return;
    // schedule creaks ahead (≤ 1.2 s): each one a slip-rate glide with a swell, pops sprinkled through it
    const V = VOICING[f.mat];
    const fk = 1.25 - 0.8 * f.sz;
    const slipK = 0.55 + 0.45 * fk;
    const s = Math.max(stress, rate);
    let t = Math.max(f.schedUntil, now + 0.02);
    while (t < now + 1.2) {
      const D = rnd(0.35, 1.3) * (1 + 1.6 * f.sz) * (1 - 0.35 * rate);
      const f0 = (V.slip[0] + (V.slip[1] - V.slip[0]) * Math.random() * (0.3 + 0.7 * s)) * slipK;
      const f1 = f0 * rnd(0.6, 1.7);
      g.a.frequency.setValueAtTime(f0, t);
      g.a.frequency.exponentialRampToValueAtTime(Math.max(2, f1), t + D);
      g.b.frequency.setValueAtTime(f0 * 1.019, t);
      g.b.frequency.exponentialRampToValueAtTime(Math.max(2, f1 * 1.019), t + D);
      g.bp1.frequency.setTargetAtTime(V.res[0] * fk * rnd(0.88, 1.12), t, D * 0.3);
      const peak = lvl * (0.3 + 0.7 * s) * rnd(0.6, 1);
      g.env.gain.setTargetAtTime(peak, t, D * 0.12);
      g.env.gain.setTargetAtTime(0, t + D * 0.7, D * 0.12);
      // pops: denser with the strain rate
      const pops = Math.round(D * (1.5 + 16 * rate) * V.pops);
      for (let k = 0; k < pops; k++) {
        const tp = t + Math.random() * D;
        g.pop.gain.setTargetAtTime(lvl * rnd(0.2, 0.7) * (0.4 + 0.6 * s), tp, 0.001);
        g.pop.gain.setTargetAtTime(0, tp + 0.004, rnd(0.006, 0.02));
      }
      const gap = (1.6 - 1.5 * clamp(0.3 * stress + 0.7 * rate, 0, 1)) * rnd(0.5, 1.5) * (1 + 0.6 * f.sz);
      t += D + gap;
    }
    f.schedUntil = t;
  }

  // ─────────────────────────────── the crown's roar ───────────────────────────────
  private startRoar(f: Fall, x: number, y: number, z: number): RoarVoice | null {
    const C = CINE.creaks;
    const ac = this.ac;
    const pink = this.bank.pink;
    const brown = this.bank.brown;
    const white = this.bank.white;
    if (!pink || !brown) return null;
    const h = this.sfx.holdVoice('sfx', 8, this.pt(x, y, z), { send: 0.5, ref: f.ref, maxDist: Math.min(C.groanMax, f.maxD) });
    if (!h) return null;
    const v = h.v;
    const t = ac.currentTime + 0.01;
    const lp = v.add(ac.createBiquadFilter());
    lp.type = 'lowpass';
    lp.Q.value = 0.5;
    lp.frequency.value = 9000;
    lp.connect(v.out);
    const s0 = ac.createBufferSource();
    s0.buffer = pink;
    s0.loop = true;
    const bp = v.add(ac.createBiquadFilter());
    bp.type = 'bandpass';
    bp.frequency.value = 120;
    bp.Q.value = 0.8;
    const gR = v.add(ac.createGain());
    gR.gain.value = 0;
    s0.connect(bp);
    bp.connect(gR);
    gR.connect(lp);
    v.src(s0, t, t + 3600, Math.random() * Math.max(0, pink.duration - 1));
    const s1 = ac.createBufferSource();
    s1.buffer = brown;
    s1.loop = true;
    const lpB = v.add(ac.createBiquadFilter());
    lpB.type = 'lowpass';
    lpB.frequency.value = 60;
    lpB.Q.value = 0.7;
    const gB = v.add(ac.createGain());
    gB.gain.value = 0;
    s1.connect(lpB);
    lpB.connect(gB);
    gB.connect(lp);
    v.src(s1, t, t + 3600, Math.random() * Math.max(0, brown.duration - 1));
    // a leaf storm in the canopy (trees, mushroom gills): high hiss fluttering at a few Hz
    let s2: AudioBufferSourceNode | null = null;
    let hp: BiquadFilterNode | null = null;
    let gL: GainNode | null = null;
    let lfoG: GainNode | null = null;
    if (white && (f.mat === 'wood' || f.mat === 'soft')) {
      s2 = ac.createBufferSource();
      s2.buffer = white;
      s2.loop = true;
      hp = v.add(ac.createBiquadFilter());
      hp.type = 'highpass';
      hp.frequency.value = f.mat === 'soft' ? 1400 : 2400;
      hp.Q.value = 0.6;
      gL = v.add(ac.createGain());
      gL.gain.value = 0;
      const lfo = ac.createOscillator();
      lfo.type = 'sine';
      lfo.frequency.value = rnd(3, 6.5);
      lfoG = v.add(ac.createGain());
      lfoG.gain.value = 0;
      lfo.connect(lfoG);
      lfoG.connect(gL.gain);
      s2.connect(hp);
      hp.connect(gL);
      gL.connect(lp);
      v.src(s2, t, t + 3600, Math.random() * Math.max(0, white.duration - 1));
      v.src(lfo, t, t + 3600);
    }
    this.stats.roars++;
    return { h, s0, s1, s2, bp, gR, lpB, gB, hp, gL, lfoG, lp };
  }

  /** Crown speed v (m/s) → level, band, the whoom under it, the leaves; Doppler 1 − w / c on rates and bands. */
  private driveRoar(f: Fall, r: RoarVoice, v: number, d: number): void {
    const C = CINE.creaks;
    const ac = this.ac;
    const c = CONFIG.audio.speedOfSound;
    const dop = clamp(1 - f.w / c, 0.6, 1.6);
    const x = clamp(v / 220, 0, 1.4);
    const lvl = C.roar * C.level * (0.5 + 0.5 * f.sz);
    setSmooth(ac, r.gR.gain, lvl * Math.pow(x, 1.6), 0.12, 0.01);
    setSmooth(ac, r.gB.gain, lvl * 0.9 * Math.pow(x, 1.3), 0.12, 0.01);
    setSmooth(ac, r.bp.frequency, Math.min(900, 70 + 2.4 * v) * dop, 0.15, 0.01);
    setSmooth(ac, r.lpB.frequency, Math.min(400, 45 + 0.9 * v) * dop, 0.15, 0.01);
    setSmooth(ac, r.s0.playbackRate, dop, 0.1, 0.005);
    setSmooth(ac, r.s1.playbackRate, dop, 0.1, 0.005);
    if (r.s2 && r.gL && r.lfoG && r.hp) {
      const leaves = lvl * 0.35 * Math.pow(Math.min(1, x), 1.2);
      setSmooth(ac, r.gL.gain, leaves, 0.15, 0.01);
      setSmooth(ac, r.lfoG.gain, leaves * 0.5, 0.15, 0.01);
      setSmooth(ac, r.s2.playbackRate, dop, 0.1, 0.005);
    }
    setSmooth(ac, r.lp.frequency, farCutoff(d), 0.3, 0.02);
  }
}

/** Size 0..1 from a height (log): 20 m → 0, 300 m → 0.53, 3 km → 1. */
function sizeK(L: number): number {
  return clamp(Math.log10(Math.max(1, L) / 20) / 2.2, 0, 1);
}
function refOf(L: number): number {
  const C = CINE.creaks;
  return C.refBase + C.refK * L;
}
function maxOf(L: number): number {
  const C = CINE.creaks;
  return Math.min(C.maxCap, C.maxBase + C.maxK * L);
}
function lerp(a: number, b: number, u: number): number {
  const t = u < 0 ? 0 : u > 1 ? 1 : u;
  return a + (b - a) * t;
}
/** Seconds for a rod from (θ0, ω0) to tip over (tests' message). */
function fallTime(th: number, om: number, k: number): number {
  let t = 0;
  for (let n = 0; n < 12000 && th < TH_MAX; n++) {
    om += k * Math.sin(th) * 0.01;
    th += om * 0.01;
    t += 0.01;
  }
  return t;
}
