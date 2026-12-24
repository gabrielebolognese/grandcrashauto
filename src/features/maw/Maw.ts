import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { G, groups, RAPIER } from '../../core/Physics';
import { CONFIG } from '../../config';
import { len2 } from '../../core/math';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import { lakesInRect } from '../../terrain/gen/height';
import { lakeId, newWaterInfo, type WaterInfo } from '../../terrain/gen/water';
import { addIceGripLayer, removeIceGripLayer } from '../thinice/hook';
import { Blowhole, K_BODY, K_PERSON, K_SHIP } from './Blowhole';
import { MC, MAW_SIZES, type MawSize } from './config';
import { Drain } from './Drain';
import { FunnelCollider } from './FunnelCollider';
import { FunnelView } from './Funnel';
import { MAW_WATER, OCEAN_HOLE } from './hooks';
import { newShape, rel, surfaceY, vTangent, type MawShape } from './shape';
import { MawVoice, creak, dive, gulp } from './sound';

/**
 * T4-N02 · The Maw: one whirlpool at a time (a new one ends the old one).
 *  - Life: spin-up 8 s (depth, sea dip, lip ramp in) → steady → close (15 s spin-down; R / restore / cleanup = at once).
 *  - Shape (shape.ts) drives the funnel mesh (uniforms), the streamed trimesh (FunnelCollider), the waterInfo hook
 *    (MAW_WATER: the funnel wall IS the water surface + the vortex current), the ocean hole (OCEAN_HOLE) and a W06 crater
 *    under it (so the seabed / lake bed, its colliders and the car's kill floor sit below the funnel).
 *  - Flow (fixedUpdate): the 64 / 40 / 24 dynamic bodies nearest to you within 1.3 R (scanned 4 Hz, one ball query):
 *    k·m·(vTarget − v), vt(r) = min(Γ/2πr, 45) with Γ = 40 R, inflow 3 → 8 m/s; cars touching the wall k = 0.35 (a fast
 *    car out-drives it), floating / loose things 0.8, airborne 0.06. Ships (≤ 8, within 3 km of you) are freed from
 *    their rails (grab + release), pushed with their mass capped at 5e6 kg and heeled toward the throat; long hulls
 *    snap in two at the lip (ships.split). The throat swallows (body disabled → Blowhole queue); you dive (2 s dark
 *    tunnel) and fly out of the Blowhole.
 *  - Drain (Drain.ts), waterspout (F07) + lightning in the mist (E03), planes swirled inside, blasts throw spray along
 *    the wall, a big one in the throat bites back. Coordinates LOCAL (originShift handled), ABSOLUTE copies for state.
 */

declare module '../../core/events' {
  interface GameEvents {
    /** T4-N02: a Maw opened / closed (LOCAL centre, rim radius m). */
    'maw.open': { position: THREE.Vector3; radius: number; size: string };
    'maw.close': { position: THREE.Vector3; radius: number };
    /** T4-N02: the throat swallowed something (kind 'body' | 'ship' | 'person' | 'player'). */
    'maw.swallow': { position: THREE.Vector3; kind: string };
  }
}

type Phase = 'none' | 'spinup' | 'steady' | 'closing';

const K_LOOSE = 0;
const K_CAR = 1;
const K_PEOPLE = 2;
const CAND = 512;
const CAP = 64;
const SHIPS = 12;

// ── scan visitor (module-level: no closure per query) ──
const cH = new Float64Array(CAND);
const cD = new Float64Array(CAND);
const cK = new Uint8Array(CAND);
let cN = 0;
let qCx = 0;
let qCz = 0;
let qR2 = 0;
let qTop = 0;
let qPx = 0;
let qPz = 0;
let qSkip = -1;
const _qt = { x: 0, y: 0, z: 0 };
function visit(col: RAPIER_T.Collider): boolean {
  const b = col.parent();
  if (!b || !b.isDynamic() || !b.isEnabled()) return true;
  const h = b.handle;
  if (h === qSkip) return true;
  for (let i = cN - 1; i >= 0 && i >= cN - 6; i--) if (cH[i] === h) return true;
  if (cN >= CAND) return false;
  const t = b.translation(_qt as RAPIER_T.Vector);
  const dx = t.x - qCx, dz = t.z - qCz;
  if (dx * dx + dz * dz > qR2 || t.y > qTop) return true;
  const gr = col.collisionGroups() >>> 16;
  cH[cN] = h;
  cD[cN] = (t.x - qPx) * (t.x - qPx) + (t.z - qPz) * (t.z - qPz);
  cK[cN] = gr & G.NPC ? K_PEOPLE : gr & (G.PLAYER | G.PARKED) || b.mass() > 900 ? K_CAR : K_LOOSE;
  cN++;
  return true;
}

const WI: WaterInfo = newWaterInfo();
const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _p = new THREE.Vector3();
const _ev = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _up = new THREE.Vector3();
const _t = { x: 0, y: 0, z: 0 };
const _lv = { x: 0, y: 0, z: 0 };
const _imp = { x: 0, y: 0, z: 0 };
const _rot = { x: 0, y: 0, z: 0, w: 1 };
const _r = { x: 0, y: 0, z: 0, w: 1 };
const ZERO = { x: 0, y: 0, z: 0 };

const smooth = (x: number): number => {
  const t = Math.min(1, Math.max(0, x));
  return t * t * (3 - 2 * t);
};

export interface MawStatus {
  phase: Phase;
  size: MawSize | null;
  water: string;
  ax: number;
  az: number;
  R: number;
  depth: number;
  spin: number;
  captured: number;
  ships: number;
  swallowed: number;
  ejected: number;
  queued: number;
  caught: boolean;
  blowhole: { on: boolean; ax: number; az: number; km: number; bearing: number; bursts: number } | null;
  drain: { on: boolean; refilling: boolean; depth: number; target: number; props: number } | null;
  spout: number;
  bolts: number;
  colliderBuilds: number;
}

export class MawSystem implements FeatureSystem {
  readonly name = 'maw';
  phase: Phase = 'none';
  size: MawSize | null = null;
  /** LOCAL live shape */
  readonly shape: MawShape = newShape();
  Dfull = 0;
  private aDfull = 0;
  spin = 0;
  /** visual / force spin (spin × drain fade) */
  private spinE = 0;
  private t = 0;
  private closeFrom = 1;
  private closeS: number = MC.spinDown;
  private clock = 0;
  /** game seconds since boot (queue times) */
  private now = 0;
  dirSign = 1;
  gamma = 1;
  kind: 'sea' | 'lake' = 'sea';
  bodyId = 'sea';
  lakeKey = 0;
  lakeR = 0;
  lakeDepth = 0;
  private lakeX = 0;
  private lakeZ = 0;
  readonly view: FunnelView;
  readonly collider: FunnelCollider;
  readonly blow: Blowhole;
  readonly drain: Drain;
  private readonly voice: MawVoice;
  private placedBX = 0;
  private placedBZ = 0;
  private placedBY = 0;
  // captured bodies (rebuilt every scan)
  private readonly capH = new Float64Array(CAP);
  private readonly capK = new Uint8Array(CAP);
  private capN = 0;
  private scanT = 0;
  private ball: RAPIER_T.Ball | null = null;
  // ships
  private readonly shipId: string[] = [];
  private readonly shipH = new Float64Array(SHIPS);
  private readonly shipL = new Float32Array(SHIPS);
  private readonly shipSplit = new Uint8Array(SHIPS);
  private shipN = 0;
  private shipScanT = 0;
  private freedShips = 0;
  // the player
  caught = false;
  private escapeCd = 0;
  private diveT = 0;
  private diveX = 0;
  private diveY = 0;
  private diveZ = 0;
  private slowT = 0;
  private overlay: HTMLDivElement | null = null;
  private hiss = 0;
  // effects
  private spoutId = -1;
  private spoutT = 0;
  private boltT = 0;
  bolts = 0;
  private gulpT = 0;
  private sprayT = 0;
  private boilT = 0;
  private creakT = 0;
  swallowed = 0;
  private dipSlotA = 0;
  private dipSlotB = 1;
  private rebuildT = 0;
  private biteNext = false;
  private gripOn = false;
  lastError = '';

  constructor(readonly ctx: GameContext) {
    this.view = new FunnelView(ctx);
    this.collider = new FunnelCollider(ctx);
    this.blow = new Blowhole(ctx);
    this.drain = new Drain(ctx);
    this.voice = new MawVoice(ctx);
    for (let i = 0; i < SHIPS; i++) this.shipId.push('');
  }

  init(): void {
    const ctx = this.ctx;
    this.view.init();
    this.drain.init();
    ctx.events.on('originShift', ({ delta }) => this.shift(delta.x, delta.z));
    ctx.events.on('qualityChanged', () => this.view.requality());
    // R while it has you = it lets go (a teleport also emits carReset: a Maw you are not in keeps spinning)
    ctx.events.on('carReset', (e) => {
      if (e.keepScene && this.diveT <= 0) return; // FR-0019: only the car left, the Maw spins on
      if (this.caught || this.diveT > 0) this.endNow();
    });
    ctx.events.on('damage.restored', (e) => !e.near && this.endNow()); // T1 hook (HEALTH-1207-b): a partial restore (one chain site) is not ours
    ctx.events.on('physicsBudget.cleanup', () => this.endNow());
    ctx.events.on('explosion', ({ position, radius }) => this.onBlast(position, radius));
  }

  // ─────────────────────────────── open / close ───────────────────────────────

  get alive(): boolean {
    return this.phase !== 'none';
  }

  /** T4-N09 Deep Freeze: the funnel freezes into an ice bowl (shape held, no vortex forces, ice colours). */
  frozen = false;
  freeze(on: boolean): boolean {
    if (on && !this.alive) return false;
    if (on === this.frozen) return true;
    this.frozen = on;
    this.view.setIce(on);
    if (on) this.voice.set(0, 0, 0, 0);
    return true;
  }

  /** Absolute centre (status, targets). */
  get ax(): number {
    return this.shape.cx + this.ctx.origin.offset.x;
  }
  get az(): number {
    return this.shape.cz + this.ctx.origin.offset.z;
  }

  /** Is (x, z) LOCAL a valid centre for a rim radius R on one water body? Fills WI from the centre. */
  private valid(x: number, z: number, R: number, body: string): boolean {
    const terr = this.ctx.terrain;
    if (!terr?.waterInfo) return false;
    const I = terr.waterInfo(x, z, WI);
    if (I.kind === 'none' || I.kind === 'river' || I.depth < 3) return false;
    if (body && I.bodyId !== body) return false;
    const id = I.bodyId;
    for (let k = 0; k < 18; k++) {
      const a = (k / 12) * Math.PI * 2;
      const rr = k < 12 ? R * 0.92 : R * 0.5;
      const aa = k < 12 ? a : ((k - 12) / 6) * Math.PI * 2 + 0.3;
      const J = terr.waterInfo(x + Math.cos(aa) * rr, z + Math.sin(aa) * rr, WI);
      if (J.kind === 'none' || J.bodyId !== id || J.depth < 1.2) return false;
    }
    terr.waterInfo(x, z, WI);
    return true;
  }

  /**
   * Open a Maw at a LOCAL point (snapped to water: the nearest valid centre within 3 km, else smaller sizes).
   * Lakes: centred on the lake, the rim fits inside it. → "ok: …" / "error: …"
   */
  open(x: number, z: number, size: MawSize): string {
    const ctx = this.ctx;
    const terr = ctx.terrain;
    if (!terr?.waterInfo) return 'error: no terrain water yet';
    if (this.alive) this.endNow();
    const o = ctx.origin.offset;
    let R = MC.radius[size] ?? 600;
    let cx = NaN;
    let cz = NaN;
    let sz: MawSize = size;
    // a lake at (or near) the point: centre it there
    const I0 = terr.waterInfo(x, z, WI);
    let lake = I0.kind === 'lake' ? this.lakeOf(I0.bodyId, x + o.x, z + o.z) : null;
    if (!lake && I0.kind === 'none') {
      // nothing under the crosshair: a lake within 1.5 km wins over the far sea
      const near = lakesInRect(x + o.x - 1500, z + o.z - 1500, x + o.x + 1500, z + o.z + 1500);
      let bd = Infinity;
      for (const L of near) {
        const d = len2(L.x - (x + o.x), L.z - (z + o.z)) - L.R;
        if (d < bd && L.R > 150) {
          bd = d;
          lake = L;
        }
      }
      if (bd > 1500) lake = null;
    }
    if (lake) {
      const lx = lake.x - o.x;
      const lz = lake.z - o.z;
      const id = lakeId(lake);
      R = Math.min(R, lake.R * 0.55);
      while (R >= 50 && !this.valid(lx, lz, R, id)) R *= 0.8;
      if (R < 50) return `error: ${lake.name ?? 'the lake'} is too small or too shallow for a Maw`;
      cx = lx;
      cz = lz;
      this.kind = 'lake';
      this.bodyId = id;
      this.lakeKey = lake.key;
      this.lakeR = lake.R;
      this.lakeDepth = lake.depth;
      this.lakeX = lx;
      this.lakeZ = lz;
    } else {
      found: for (let si = MAW_SIZES.indexOf(size); si >= 0; si--) {
        sz = MAW_SIZES[si];
        R = MC.radius[sz];
        if (this.valid(x, z, R, '')) {
          cx = x;
          cz = z;
          break;
        }
        const step = Math.max(200, R * 0.6);
        for (let ring = 1; ring * step <= 3000; ring++) {
          const n = 6 * ring;
          for (let k = 0; k < n; k++) {
            const a = (k / n) * Math.PI * 2;
            const px = x + Math.cos(a) * ring * step;
            const pz = z + Math.sin(a) * ring * step;
            if (this.valid(px, pz, R, '')) {
              cx = px;
              cz = pz;
              break found;
            }
          }
        }
      }
      if (!(cx === cx)) return 'error: no open water within 3 km big enough for a Maw (try the sea off the city, or a lake)';
      const I = terr.waterInfo(cx, cz, WI);
      this.kind = I.kind === 'lake' ? 'lake' : 'sea';
      this.bodyId = I.bodyId || 'sea';
      this.lakeR = 0;
      lake = this.kind === 'lake' ? this.lakeOf(this.bodyId, cx + o.x, cz + o.z) : null;
      if (lake) {
        this.lakeKey = lake.key;
        this.lakeR = lake.R;
        this.lakeDepth = lake.depth;
        this.lakeX = lake.x - o.x;
        this.lakeZ = lake.z - o.z;
      } else if (this.kind === 'lake') {
        this.lakeKey = 0;
        this.lakeR = R * 1.6;
        this.lakeDepth = Math.max(6, I.depth);
        this.lakeX = cx;
        this.lakeZ = cz;
      }
    }
    const still = this.kind === 'lake' ? (lake?.level ?? WI.level) : CONFIG.world.waterLevel;
    // shape
    const s = this.shape;
    s.cx = cx;
    s.cz = cz;
    s.still = still;
    s.R = R;
    s.r0 = MC.throatK * R;
    s.e = MC.exponent;
    s.D = 0;
    s.aR = R * MC.dipRadiusK;
    s.aD = 0;
    s.lip = 0;
    s.bD = 0;
    s.bx = cx;
    s.bz = cz;
    s.bR = 1;
    this.Dfull = MC.depthK * R;
    // the crater under it: never below ~0 m absolute (terrain cells under -3.2 m are not drawn: a drained lake bed
    // would show a hole into the void), and a lake's funnel never goes deeper than that crater
    let craterD = this.Dfull + 40;
    if (this.kind === 'lake') {
      const bed = still - Math.max(2, this.lakeDepth);
      craterD = Math.max(4, Math.min(craterD, bed - 1));
      this.Dfull = Math.max(8, Math.min(this.Dfull, this.lakeDepth + craterD - 8));
    }
    this.aDfull = Math.min(MC.dipMax, this.Dfull * MC.dipDepthK);
    this.gamma = MC.gammaK * R;
    this.size = sz;
    this.phase = 'spinup';
    this.t = 0;
    this.spin = 0;
    this.spinE = 0;
    this.capN = 0;
    this.shipN = 0;
    this.freedShips = 0;
    this.swallowed = 0;
    this.scanT = 0;
    this.shipScanT = 0.5;
    this.rebuildT = 0;
    this.biteNext = false;
    this.lastError = '';
    const ax = cx + o.x;
    const az = cz + o.z;
    // counter-clockwise in the north, a seeded 1 in 5 the other way
    this.dirSign = Math.abs(Math.round(ax * 0.013) * 31 + Math.round(az * 0.017) * 17) % 5 === 0 ? -1 : 1;
    // the seabed / lake bed under the funnel goes deeper than the funnel (colliders, kill floor, waterInfo depth)
    try {
      terr.addModifier?.({ kind: 'crater', ax, az, r: R * 1.02, depth: craterD, rim: 0, source: 'maw' });
    } catch {
      /* no W06 */
    }
    this.blow.place(ax, az, R, this.now);
    this.placedBX = this.blow.x;
    this.placedBZ = this.blow.z;
    this.placedBY = this.blow.y;
    if (!this.blow.on) this.blowholeAtThroat();
    MAW_WATER.fn = this.waterFn;
    if (!this.gripOn) {
      addIceGripLayer(this.grip);
      this.gripOn = true;
    }
    this.view.uGlow.setRGB(0, 0, 0);
    _ev.set(cx, still, cz);
    ctx.events.emit('maw.open', { position: _ev, radius: R, size: sz });
    try {
      ctx.events.emit('bigMoment', { position: _ev.clone(), score: 0.85, kind: 'maw.open', radius: R });
    } catch {
      /* no director */
    }
    const where = this.kind === 'lake' ? `in ${lake?.name ?? 'the lake'}` : 'on the sea';
    const bh = this.blow.dist > 0 ? `; the Blowhole is ${(this.blow.dist / 1000).toFixed(1)} km away (bearing ${Math.round(this.blow.bearing)}°)` : '';
    return `ok: ${sz === size ? '' : `(${size} did not fit: ${sz}) `}a ${Math.round(R * 2)} m Maw opens ${where} at ${Math.round(ax)} ${Math.round(az)}, ${Math.round(this.Dfull)} m deep${bh}`;
  }

  private lakeOf(id: string, ax: number, az: number): ReturnType<typeof lakesInRect>[number] | null {
    for (const L of lakesInRect(ax - 4000, az - 4000, ax + 4000, az + 4000)) if (lakeId(L) === id) return L;
    return null;
  }

  /** Spin down (s seconds, default 15); a drained lake refills. */
  close(seconds: number = MC.spinDown): string {
    if (!this.alive) return 'error: no Maw is open';
    if (this.phase === 'closing') {
      this.closeS = Math.min(this.closeS, seconds);
      return 'ok: already closing';
    }
    this.phase = 'closing';
    this.closeFrom = this.spin;
    this.closeS = Math.max(0.5, seconds);
    this.t = 0;
    this.drain.refill();
    return `ok: the Maw spins down (${Math.round(this.closeS)} s)${this.drain.on ? '; the water comes back' : ''}`;
  }

  /** Close at once (R, restore, cleanup, a new Maw): the queue comes out of the Blowhole now. */
  endNow(): void {
    if (!this.alive) return;
    const ctx = this.ctx;
    this.blow.flush(this.now);
    if (this.diveT > 0) this.finishDive();
    if (this.frozen) this.freeze(false); // T4-N09
    this.phase = 'none';
    this.spin = 0;
    this.spinE = 0;
    this.capN = 0;
    this.shipN = 0;
    this.caught = false;
    this.collider.clear();
    this.drain.stop();
    this.view.hide();
    this.view.beginRings(this.clock);
    this.view.endRings();
    try {
      ctx.env.setWaterDip?.(0, 0, 0, 0, this.dipSlotA);
      ctx.env.setWaterDip?.(0, 0, 0, 0, this.dipSlotB);
    } catch {
      /* env gone */
    }
    OCEAN_HOLE.set(0, 0, 0, 0);
    MAW_WATER.fn = null;
    if (this.gripOn) {
      removeIceGripLayer(this.grip);
      this.gripOn = false;
    }
    this.endSpout();
    if (this.overlay) this.overlay.style.opacity = '0';
    this.voice.set(0, 0, 0, 0);
    this.blow.clear();
    if (this.slowT > 0) {
      ctx.game.holdTimeScale('maw', null);
      this.slowT = 0;
    }
    _ev.set(this.shape.cx, this.shape.still, this.shape.cz);
    ctx.events.emit('maw.close', { position: _ev, radius: this.shape.R });
  }

  // ─────────────────────────────── page options ───────────────────────────────

  startDrain(): string {
    if (!this.alive) return 'error: no Maw is open (maw maw here first)';
    if (this.phase === 'closing') return 'error: the Maw is closing';
    if (this.drain.on) return `ok: already draining (${Math.round(this.drain.bD)} / ${Math.round(this.drain.target)} m)`;
    const s = this.shape;
    if (this.kind === 'lake') return `ok: ${this.drain.start('lake', this.lakeX, this.lakeZ, this.lakeR, this.lakeDepth, s.still, this.lakeKey)}`;
    return `ok: ${this.drain.start('sea', s.cx, s.cz, 0, 0, s.still, 0)}`;
  }

  setBlowhole(on: boolean): string {
    this.blow.on = on;
    if (!this.alive) return `ok: Blowhole ${on ? 'on' : 'off'} for the next Maw`;
    if (on) {
      this.blow.x = this.placedBX;
      this.blow.z = this.placedBZ;
      this.blow.y = this.placedBY;
    } else this.blowholeAtThroat();
    return `ok: Blowhole ${on ? `on (${(this.blow.dist / 1000).toFixed(1)} km away)` : 'off: what it swallows comes back up its own throat'}`;
  }

  private blowholeAtThroat(): void {
    this.blow.x = this.shape.cx;
    this.blow.z = this.shape.cz;
    this.blow.y = this.shape.still;
  }

  /** F07 waterspout out of the throat for 40 s + E03 bolts from the mist. */
  spout(): string {
    if (!this.alive) return 'error: no Maw is open';
    const tor = this.ctx.features.tornado;
    if (!tor) return 'error: tornadoes are off (F07 not loaded)';
    this.endSpout();
    _v.set(this.shape.cx, this.shape.still, this.shape.cz);
    try {
      this.spoutId = tor.spawn({ at: _v, size: 'big', source: 'maw' });
    } catch {
      this.spoutId = -1;
    }
    if (this.spoutId < 0) return 'error: the waterspout would not form';
    this.spoutT = MC.spout.seconds;
    this.boltT = 1;
    return `ok: a waterspout spins up out of the throat for ${MC.spout.seconds} s (lightning in the mist)`;
  }

  private endSpout(): void {
    if (this.spoutId >= 0) {
      try {
        this.ctx.features.tornado?.end(this.spoutId);
      } catch {
        /* gone */
      }
    }
    this.spoutId = -1;
    this.spoutT = 0;
  }

  /** Pull the nearest n ships in (they steam at the Maw at OVERDRIVE); none near = n hulls spawn on the rim. */
  feed(n = 3): string {
    if (!this.alive) return 'error: no Maw is open';
    const ships = this.ctx.features.ships ?? this.ctx.ships;
    if (!ships) return 'error: no ships (SH01 not loaded)';
    const ax = this.ax, az = this.az;
    const list = ships.list().filter((s) => s.state !== 'held' && s.state !== 'driven' && (s.ax - ax) ** 2 + (s.az - az) ** 2 < 8000 * 8000);
    list.sort((a, b) => (a.ax - ax) ** 2 + (a.az - az) ** 2 - ((b.ax - ax) ** 2 + (b.az - az) ** 2));
    let got = 0;
    const names: string[] = [];
    for (const s of list) {
      if (got >= n) break;
      if (ships.ram?.(s.id, ax, az)) {
        got++;
        names.push(`#${s.id} ${s.type}`);
      }
    }
    // nothing out there: hulls appear on the outer ring
    const types = ['trawler', 'ferry', 'container', 'yacht', 'tanker'] as const;
    const s = this.shape;
    for (let i = 0; got < n && i < n * 2; i++) {
      const a = Math.random() * Math.PI * 2;
      const r = s.R * (0.85 + Math.random() * 0.2);
      _p.set(s.cx + Math.cos(a) * r, s.still, s.cz + Math.sin(a) * r);
      const yaw = Math.atan2(-Math.sin(a) * this.dirSign, Math.cos(a) * this.dirSign);
      const info = ships.spawn(types[i % types.length], { position: _p, yaw, speedKn: 6 });
      if (info) {
        got++;
        names.push(`#${info.id} ${info.type} (spawned on the rim)`);
      }
    }
    return got ? `ok: feeding the Maw: ${names.join(', ')}` : 'error: no ship could be sent in';
  }

  /** ESCAPE: one outward kick (25 m/s) while you are caught, 1 per 8 s. */
  escape(): string {
    if (!this.caught) return 'error: you are not caught by a Maw';
    if (this.escapeCd > 0) return `error: wait ${this.escapeCd.toFixed(1)} s`;
    const b = this.playerBody();
    if (!b) return 'error: nothing to push';
    const t = b.translation(_t as RAPIER_T.Vector);
    const dx = t.x - this.shape.cx, dz = t.z - this.shape.cz;
    const d = Math.sqrt(dx * dx + dz * dz) || 1;
    const lv = b.linvel(_lv as RAPIER_T.Vector);
    const k = MC.escape.speed;
    _lv.x = lv.x + (dx / d) * k;
    _lv.y = Math.max(lv.y, 0) + 6;
    _lv.z = lv.z + (dz / d) * k;
    b.setLinvel(_lv, true);
    this.escapeCd = MC.escape.cooldown;
    return 'ok: ESCAPE: kicked outward at 25 m/s';
  }

  // ─────────────────────────────── per frame ───────────────────────────────

  update(dt: number): void {
    const ctx = this.ctx;
    this.now += dt;
    if (this.escapeCd > 0) this.escapeCd -= dt;
    if (this.slowT > 0) {
      this.slowT -= ctx.engine.realDt;
      if (this.slowT <= 0) ctx.game.holdTimeScale('maw', null);
    }
    if (!this.alive) return;
    if (this.frozen) {
      // T4-N09: an ice bowl: the shape is held (re-issued LOCAL every frame for origin shifts), nothing moves
      const s = this.shape;
      try {
        if (s.aD > 0.01) ctx.env.setWaterDip?.(s.cx, s.cz, s.aR, s.aD, this.dipSlotA);
        if (s.bD > 0.01) ctx.env.setWaterDip?.(s.bx, s.bz, s.bR, s.bD, this.dipSlotB);
      } catch {
        /* env gone */
      }
      OCEAN_HOLE.set(s.cx, s.cz, s.R * 0.985, this.spinE > 0.02 ? 1 : 0);
      this.view.setShape(s, this.spinE, this.Dfull, this.clock, this.gamma, this.dirSign, smooth(this.spinE / 0.12));
      return;
    }
    this.t += dt;
    this.clock = (this.clock + dt) % 1800;
    // life
    if (this.phase === 'spinup') {
      this.spin = smooth(this.t / MC.spinUp);
      if (this.t >= MC.spinUp) {
        this.phase = 'steady';
        this.spin = 1;
      }
    } else if (this.phase === 'closing') {
      this.spin = this.closeFrom * (1 - smooth(this.t / this.closeS));
      if (this.t >= this.closeS && !this.drain.refilling) {
        this.endNow();
        return;
      }
    }
    // drain
    this.drain.update(dt);
    if (this.drain.met) this.refillMeets();
    const drainFade = this.drain.on && this.drain.kind === 'lake' ? 1 - smooth((this.drain.fraction - 0.55) / 0.45) : 1;
    this.spinE = this.spin * drainFade;
    const s = this.shape;
    s.D = this.Dfull * this.spinE;
    s.aD = this.aDfull * this.spinE;
    s.lip = MC.lip * this.spinE;
    s.bD = this.drain.bD;
    s.bx = this.drain.x;
    s.bz = this.drain.z;
    s.bR = this.drain.bR;
    // the sea around it (O01 uniforms, LOCAL: re-issued every frame with our shifted numbers)
    try {
      const env = ctx.env;
      if (s.aD > 0.01) env.setWaterDip?.(s.cx, s.cz, s.aR, s.aD, this.dipSlotA);
      else env.setWaterDip?.(0, 0, 0, 0, this.dipSlotA);
      if (s.bD > 0.01) env.setWaterDip?.(s.bx, s.bz, s.bR, s.bD, this.dipSlotB);
      else env.setWaterDip?.(0, 0, 0, 0, this.dipSlotB);
    } catch {
      /* env gone */
    }
    OCEAN_HOLE.set(s.cx, s.cz, s.R * 0.985, this.spinE > 0.02 ? 1 : 0);
    this.view.setShape(s, this.spinE, this.Dfull, this.clock, this.gamma, this.dirSign, smooth(this.spinE / 0.12));
    // collider: rebuilt when the shape moved (spin-up / spin-down steps, a drain), gone when flat
    this.rebuildT -= dt;
    if (this.spinE < 0.2) {
      if (this.collider.live) this.collider.clear();
    } else if (this.rebuildT <= 0 && (!this.collider.live || Math.abs(s.D - this.collider.builtD) > 0.18 * this.Dfull || Math.abs(s.bD - this.collider.builtB) > 3)) {
      this.collider.set(s);
      this.rebuildT = 1.2;
    }
    // mist out of the throat
    const throatY = s.still - this.drain.dipAt(s.cx, s.cz) - s.D;
    const om = (this.dirSign * vTangent(this.gamma, s.r0 * 2, MC.vtMax) * this.spinE) / (s.r0 * 2);
    this.view.updateMist(dt, s.cx, throatY, s.cz, s.r0, s.D, this.spinE, om);
    // spray rings: the rim crest, the refill wave, the Blowhole's boil
    this.view.beginRings(this.clock);
    const rimY = s.still - this.drain.dipAt(s.cx + s.R, s.cz) + rel(s, s.R) - 1.2;
    this.view.ring(s.cx, rimY, s.cz, s.R, 4 + s.R * 0.012, 0.95 * this.spinE, this.dirSign, 0.6);
    const rr = this.drain.ringRadius();
    if (rr > 5) {
      const ry = s.still - this.drain.dipAt(this.drain.x + rr, this.drain.z) - 1;
      this.view.ring(this.drain.x, ry, this.drain.z, rr, 7, 1, 0.2, 1.2);
    }
    if (this.blow.on && this.blow.dist > 0) this.view.ring(this.blow.x, this.blow.y - 0.6, this.blow.z, 24, 2.5, 0.75 * this.spin, 0.4, 0.3);
    this.view.endRings();
    // the Blowhole
    const out = this.blow.update(this.now, this.spin > 0.5 && this.phase !== 'closing');
    if (out > 0 && this.blow.lastShip) {
      _ev.set(this.blow.x, this.blow.y + 60, this.blow.z);
      ctx.events.emit('bigMoment', { position: _ev.clone(), score: 0.9, kind: 'maw.blowhole', radius: 120 });
    }
    this.boilT -= dt;
    if (this.boilT <= 0 && this.blow.dist > 0 && this.spin > 0.3) {
      this.boilT = 0.25;
      const cam = ctx.engine.camera.position;
      if ((cam.x - this.blow.x) ** 2 + (cam.z - this.blow.z) ** 2 < 2500 * 2500) this.blow.boil();
    }
    // waterspout + lightning in the mist
    if (this.spoutId >= 0) {
      this.spoutT -= dt;
      const tor = ctx.features.tornado;
      if (tor) tor.steer(this.ax, this.az, this.spoutId);
      this.boltT -= dt;
      if (this.boltT <= 0) {
        this.boltT = MC.spout.boltEvery * (0.7 + Math.random() * 0.6);
        this.bolt(throatY);
      }
      if (this.spoutT <= 0) this.endSpout();
    }
    // the player: dive overlay, sound
    this.updateDive(dt);
    const cam = ctx.engine.camera.position;
    const dc = Math.sqrt((cam.x - s.cx) ** 2 + (cam.z - s.cz) ** 2);
    const dRim = Math.max(0, dc - s.R);
    const roar = this.spinE * (dc < s.R ? 1 : 1 / (1 + (dRim / 700) * (dRim / 700)));
    const gurgle = this.drain.on && !this.drain.refilling && this.drain.bD < this.drain.target ? 1 / (1 + (dc / 900) * (dc / 900)) : 0;
    this.voice.set(roar, this.spinE, this.hiss, gurgle);
    // a ship creaks now and then
    this.creakT -= dt;
    if (this.creakT <= 0 && this.shipN > 0) {
      this.creakT = 3 + Math.random() * 4;
      const sb = ctx.physics.world.getRigidBody(this.shipH[Math.floor(Math.random() * this.shipN)]);
      if (sb) {
        const t = sb.translation(_t as RAPIER_T.Vector);
        _p.set(t.x, t.y, t.z);
        creak(ctx, _p);
      }
    }
    if (this.gulpT > 0) this.gulpT -= dt;
    if (this.sprayT > 0) this.sprayT -= dt;
  }

  /** E03 bolt from the top of the mist column to the funnel wall. */
  private bolt(throatY: number): void {
    const ss = this.ctx.features.stormstrike;
    if (!ss) return;
    const s = this.shape;
    const a = Math.random() * Math.PI * 2;
    const r = s.r0 + Math.random() * s.R * 0.5;
    _v.set(s.cx + Math.cos(a) * s.r0, throatY + s.D + 220, s.cz + Math.sin(a) * s.r0);
    _v2.set(s.cx + Math.cos(a) * r, 0, s.cz + Math.sin(a) * r);
    _v2.y = surfaceY(s, _v2.x, _v2.z);
    try {
      if (ss.strike({ from: _v.clone(), to: _v2.clone(), source: 'maw', warn: false })) this.bolts++;
    } catch {
      /* E03 busy */
    }
  }

  /** The converging refill ring met in the middle: a column. */
  private refillMeets(): void {
    const ctx = this.ctx;
    _p.set(this.drain.x, this.shape.still, this.drain.z);
    _v.set(0, -70, 0);
    try {
      ctx.fx.waterImpact?.({ position: _p, velocity: _v, size: 20, cls: 'huge', waterY: this.shape.still, events: false, source: 'maw.refill' });
    } catch {
      /* fx down */
    }
    ctx.events.emit('bigMoment', { position: _p.clone(), score: 0.8, kind: 'maw.refill', radius: 60 });
  }

  // ─────────────────────────────── fixed step: forces ───────────────────────────────

  fixedUpdate(dt: number): void {
    if (!this.alive || this.spinE <= 0.01 || this.frozen) {
      this.caught = false;
      this.hiss = 0;
      return;
    }
    const ctx = this.ctx;
    const world = ctx.physics.world;
    this.scanT -= dt;
    if (this.scanT <= 0) {
      this.scanT = 1 / MC.scanHz;
      this.scan();
    }
    this.shipScanT -= dt;
    if (this.shipScanT <= 0) {
      this.shipScanT = 1;
      this.scanShips();
    }
    const s = this.shape;
    const spin = this.spinE;
    const chassis = ctx.vehicle.chassis;
    const ph = chassis && ctx.game.mode === 'car' ? chassis.handle : -1;
    let caught = false;
    let hiss = 0;
    // the player holds still in the throat while diving
    if (this.diveT > 0 && chassis) {
      _t.x = this.diveX;
      _t.y = this.diveY;
      _t.z = this.diveZ;
      chassis.setTranslation(_t, false);
      chassis.setLinvel(ZERO, false);
    }
    for (let i = 0; i < this.capN; i++) {
      const h = this.capH[i];
      const b = world.getRigidBody(h);
      if (!b || !b.isEnabled() || !b.isDynamic()) continue;
      const t = b.translation(_t as RAPIER_T.Vector);
      const dx = t.x - s.cx, dz = t.z - s.cz;
      const r = Math.sqrt(dx * dx + dz * dz) || 0.01;
      if (r > s.R * MC.capRadiusK) continue;
      const surf = surfaceY(s, t.x, t.z);
      const above = t.y - surf;
      const kind = this.capK[i];
      const isPlayer = h === ph;
      if (isPlayer && this.diveT > 0) continue;
      // swallowed?
      const base = s.still - this.drain.dipAt(t.x, t.z);
      if (r < s.r0 + MC.throatReach && (t.y < base - s.D * 0.55 || t.y < base - s.D + 15)) {
        if (isPlayer) this.startDive();
        else this.swallow(b, kind === K_PEOPLE ? K_PERSON : K_BODY);
        continue;
      }
      const edge = r < s.R ? 1 : Math.max(0, 1 - (r - s.R) / (0.3 * s.R));
      const vt = vTangent(this.gamma, r, MC.vtMax) * spin * edge;
      const vin = (MC.inflow[0] + (MC.inflow[1] - MC.inflow[0]) * Math.max(0, 1 - r / s.R)) * spin * edge;
      const ix = -dx / r, iz = -dz / r;
      const tx = -iz * this.dirSign, tz = ix * this.dirSign;
      const wx = tx * vt + ix * vin;
      const wz = tz * vt + iz * vin;
      const onWall = above < (kind === K_CAR ? 3 : 4.5);
      const k = kind === K_CAR ? (onWall ? MC.kCar : MC.kAir) : onWall ? MC.kFloat : MC.kAir;
      const m = b.mass();
      const lv = b.linvel(_lv as RAPIER_T.Vector);
      const g = Math.min(1, k * dt);
      _imp.x = m * (wx - lv.x) * g;
      _imp.z = m * (wz - lv.z) * g;
      _imp.y = kind !== K_CAR && onWall && r < s.R ? -m * MC.wallPull * dt : 0;
      b.applyImpulse(_imp, true);
      if (isPlayer && r < s.R * 1.02 && above < 8) {
        caught = true;
        hiss = Math.min(1, Math.sqrt(lv.x * lv.x + lv.z * lv.z) / 30);
      }
    }
    this.caught = caught;
    this.hiss = hiss;
    this.shipForces(dt);
    this.planeSwirl(dt);
  }

  /** The player-controlled body (car chassis in car mode). */
  private playerBody(): RAPIER_T.RigidBody | null {
    const ctx = this.ctx;
    if (ctx.game.mode === 'car') return ctx.vehicle.chassis ?? null;
    if (ctx.game.mode === 'plane') return ctx.planes.currentTracked?.body ?? null;
    return null;
  }

  /** 4 Hz: one ball query → the nearest bodies to you within 1.3 R (on water / the funnel). */
  private scan(): void {
    const ctx = this.ctx;
    const s = this.shape;
    if (!this.ball) {
      try {
        this.ball = new RAPIER.Ball(1);
      } catch {
        return;
      }
    }
    const Rc = s.R * MC.capRadiusK;
    this.ball.radius = Rc;
    cN = 0;
    qCx = s.cx;
    qCz = s.cz;
    qR2 = Rc * Rc;
    qTop = s.still + 40;
    const me = ctx.engine.camera.position;
    qPx = me.x;
    qPz = me.z;
    qSkip = ctx.planes.currentTracked?.body?.handle ?? -1;
    _v.set(s.cx, s.still - s.D * 0.5, s.cz);
    try {
      ctx.physicsBudget.thawNear?.(s.cx, s.still, s.cz, Math.min(Rc, 400));
    } catch {
      /* no budget */
    }
    try {
      ctx.physics.world.intersectionsWithShape(_v, _rot, this.ball, visit, undefined, groups(G.ALL, G.PROP | G.PARKED | G.PLAYER | G.NPC | G.DEBRIS | G.PLANE));
    } catch {
      return;
    }
    const q = ctx.quality;
    const cap = Math.min(CAP, q.isMobile ? MC.maxBodies.low : ((MC.maxBodies as Record<string, number>)[q.level] ?? MC.maxBodies.medium));
    let n = 0;
    while (n < cap) {
      let best = -1;
      let bd = Infinity;
      for (let j = 0; j < cN; j++) if (cD[j] < bd) {
        bd = cD[j];
        best = j;
      }
      if (best < 0) break;
      cD[best] = Infinity;
      const h = cH[best];
      let dup = false;
      for (let i = 0; i < n; i++) if (this.capH[i] === h) dup = true;
      if (dup) continue;
      // only things over the water / the funnel (a car on the beach road stays put)
      const b = ctx.physics.world.getRigidBody(h);
      if (!b) continue;
      const t = b.translation(_t as RAPIER_T.Vector);
      const dx = t.x - s.cx, dz = t.z - s.cz;
      if (dx * dx + dz * dz > s.R * s.R && ctx.world.groundHeightAt(t.x, t.z) > s.still - 0.5) continue;
      this.capH[n] = h;
      this.capK[n] = cK[best];
      n++;
    }
    this.capN = n;
  }

  /** 1 Hz: ships within 1.3 R (and 3 km of you) come off their rails into the flow. */
  private scanShips(): void {
    const ctx = this.ctx;
    const ships = ctx.features.ships ?? ctx.ships;
    if (!ships) return;
    const s = this.shape;
    const o = ctx.origin.offset;
    const cam = ctx.engine.camera.position;
    const pax = cam.x + o.x, paz = cam.z + o.z;
    const ax = this.ax, az = this.az;
    const reach = s.R * MC.capRadiusK;
    // drop the gone ones
    let n = 0;
    for (let i = 0; i < this.shipN; i++) {
      const info = ships.get(this.shipId[i]);
      const b = info?.body;
      if (!info || !b || !b.isDynamic()) continue;
      if ((info.ax - ax) ** 2 + (info.az - az) ** 2 > (reach + 200) ** 2) continue;
      this.shipId[n] = this.shipId[i];
      this.shipH[n] = b.handle;
      this.shipL[n] = this.shipL[i];
      this.shipSplit[n] = this.shipSplit[i];
      n++;
    }
    this.shipN = n;
    if (this.phase === 'closing') return;
    for (const info of ships.list()) {
      if (this.shipN >= Math.min(SHIPS, MC.maxShips + 4)) break;
      const L = ships.specs[info.type]?.L ?? 40;
      if ((info.ax - ax) ** 2 + (info.az - az) ** 2 > (reach + L * 0.5) ** 2) continue;
      if ((info.ax - pax) ** 2 + (info.az - paz) ** 2 > MC.shipReach * MC.shipReach) continue;
      let known = false;
      for (let i = 0; i < this.shipN; i++) if (this.shipId[i] === info.id) known = true;
      if (known || info.state === 'held') continue;
      let body = info.body;
      if (!body || !body.isDynamic()) {
        if (this.freedShips >= MC.maxShips || !ships.grab) continue;
        const hold = ships.grab(info.id);
        if (!hold) continue;
        // off the rails with the speed it had, into the flow
        const hd = ((info.heading * Math.PI) / 180);
        const v = info.speedKn * 0.514;
        hold.release({ x: Math.sin(hd) * v, y: 0, z: -Math.cos(hd) * v }, ZERO);
        body = hold.body;
        this.freedShips++;
        // the horn as she heels into the outer ring
        try {
          (ships as { blow?: (r: unknown, long: boolean) => void }).blow?.((ships as { rec?: (id: string) => unknown }).rec?.(info.id), true);
        } catch {
          /* no horn */
        }
      }
      if (!body) continue;
      const k = this.shipN++;
      this.shipId[k] = info.id;
      this.shipH[k] = body.handle;
      this.shipL[k] = L;
      this.shipSplit[k] = 0;
    }
  }

  private shipForces(dt: number): void {
    const ctx = this.ctx;
    const ships = ctx.features.ships ?? ctx.ships;
    if (!ships || !this.shipN) return;
    const world = ctx.physics.world;
    const s = this.shape;
    const spin = this.spinE;
    for (let i = 0; i < this.shipN; i++) {
      const b = world.getRigidBody(this.shipH[i]);
      if (!b || !b.isEnabled() || !b.isDynamic()) continue;
      const t = b.translation(_t as RAPIER_T.Vector);
      const dx = t.x - s.cx, dz = t.z - s.cz;
      const r = Math.sqrt(dx * dx + dz * dz) || 0.01;
      if (r > s.R * MC.capRadiusK) continue;
      const L = this.shipL[i];
      const id = this.shipId[i];
      const driven = ships.driving?.id === id;
      // the lip: long hulls snap, the rest goes down the throat
      if (r < s.r0 + MC.throatReach + L * 0.3 && !driven) {
        if (!this.shipSplit[i] && L > 2 * s.r0 && ships.split) {
          this.shipSplit[i] = 1;
          const pieces = ships.split(id, 0.5);
          if (pieces) {
            _ev.set(t.x, t.y, t.z);
            ctx.events.emit('bigMoment', { position: _ev.clone(), score: 0.95, kind: 'maw.shipSplit', radius: L });
            ctx.events.emit('toast', { text: `🌀 ${ships.specs[ships.get(id)?.type ?? 'liner']?.name ?? 'A ship'} breaks in two on the lip`, ms: 2600 });
            this.shipScanT = 0; // pick the pieces up at once
            continue;
          }
        }
        if (r < s.r0 + MC.throatReach + L * 0.15) {
          this.swallow(b, K_SHIP, id);
          continue;
        }
      }
      const edge = r < s.R ? 1 : Math.max(0, 1 - (r - s.R) / (0.3 * s.R));
      const vt = vTangent(this.gamma, r, MC.vtMax) * spin * edge;
      const vin = (MC.inflow[0] + (MC.inflow[1] - MC.inflow[0]) * Math.max(0, 1 - r / s.R)) * spin * edge;
      const ix = -dx / r, iz = -dz / r;
      const tx = -iz * this.dirSign, tz = ix * this.dirSign;
      const m = Math.min(b.mass(), MC.shipMassCap);
      const lv = b.linvel(_lv as RAPIER_T.Vector);
      const g = Math.min(1, MC.kFloat * dt);
      _imp.x = m * (tx * vt + ix * vin - lv.x) * g;
      _imp.y = 0;
      _imp.z = m * (tz * vt + iz * vin - lv.z) * g;
      b.applyImpulse(_imp, true);
      // heel toward the throat: rotate 'up' toward (up + inward·heel)
      const rq = b.rotation(_r as RAPIER_T.Rotation);
      _q.set(rq.x, rq.y, rq.z, rq.w);
      _up.set(0, 1, 0).applyQuaternion(_q);
      const lean = MC.heel * spin * edge * Math.min(1, 1.4 - r / s.R);
      _v.set(ix * lean, 1, iz * lean).normalize();
      _v2.crossVectors(_up, _v); // axis × sin(angle)
      const I = m * (0.12 * L) * (0.12 * L);
      const av = b.angvel(_lv as RAPIER_T.Vector);
      const kk = Math.min(1, 1.5 * dt);
      _imp.x = (_v2.x * 1.2 - av.x * 0.4) * I * kk;
      _imp.y = 0;
      _imp.z = (_v2.z * 1.2 - av.z * 0.4) * I * kk;
      b.applyTorqueImpulse(_imp, true);
    }
  }

  /** Planes below the lip get a sideways swirl push (20 % of vt) and some turbulence. */
  private planeSwirl(dt: number): void {
    const ctx = this.ctx;
    if (ctx.game.mode !== 'plane') return;
    const b = ctx.planes.currentTracked?.body;
    if (!b || !b.isDynamic()) return;
    const s = this.shape;
    const t = b.translation(_t as RAPIER_T.Vector);
    const dx = t.x - s.cx, dz = t.z - s.cz;
    const r = Math.sqrt(dx * dx + dz * dz) || 0.01;
    if (r > s.R * 1.05 || t.y > s.still + 25) return;
    const vt = vTangent(this.gamma, r, MC.vtMax) * this.spinE * 0.2;
    const m = b.mass();
    const ix = -dx / r, iz = -dz / r;
    _imp.x = -iz * this.dirSign * vt * m * dt * 1.5;
    _imp.y = (Math.random() - 0.5) * 6 * m * dt * this.spinE;
    _imp.z = ix * this.dirSign * vt * m * dt * 1.5;
    b.applyImpulse(_imp, true);
    if (Math.random() < 0.15) {
      const av = b.angvel(_lv as RAPIER_T.Vector);
      _lv.x = av.x + (Math.random() - 0.5) * 0.08 * this.spinE;
      _lv.y = av.y;
      _lv.z = av.z + (Math.random() - 0.5) * 0.08 * this.spinE;
      b.setAngvel(_lv, true);
    }
  }

  // ─────────────────────────────── the throat ───────────────────────────────

  private swallow(b: RAPIER_T.RigidBody, kind: number, ship = ''): void {
    const ctx = this.ctx;
    const t = b.translation(_t as RAPIER_T.Vector);
    _p.set(t.x, t.y, t.z);
    try {
      b.setLinvel(ZERO, false);
      b.setAngvel(ZERO, false);
      b.setEnabled(false);
    } catch {
      return;
    }
    this.swallowed++;
    this.blow.push(kind, b.handle, ship, this.now);
    // drop it from the captured list (no force on a disabled body anyway)
    for (let i = 0; i < this.shipN; i++) {
      if (this.shipH[i] === b.handle) {
        const last = --this.shipN;
        this.shipId[i] = this.shipId[last];
        this.shipH[i] = this.shipH[last];
        this.shipL[i] = this.shipL[last];
        this.shipSplit[i] = this.shipSplit[last];
        break;
      }
    }
    const big = kind === K_SHIP;
    if (this.gulpT <= 0 || big) {
      this.gulpT = 0.35;
      gulp(ctx, _p, big ? 60 : 4);
      // a spout up the throat (40 m)
      _v.set(0, -40, 0);
      _v2.set(this.shape.cx, _p.y, this.shape.cz);
      try {
        ctx.fx.waterImpact?.({ position: _v2, velocity: _v, size: big ? 14 : 4, cls: big ? 'huge' : 'big', waterY: Math.max(_p.y, this.shape.still - this.shape.D), events: false, source: 'maw.throat' });
      } catch {
        /* fx down */
      }
    }
    ctx.events.emit('maw.swallow', { position: _p, kind: kind === K_SHIP ? 'ship' : kind === K_PERSON ? 'person' : 'body' });
  }

  /** You reached the throat: 2 s dark tunnel, then the Blowhole. */
  private startDive(): void {
    const ctx = this.ctx;
    const ch = ctx.vehicle.chassis;
    if (!ch || this.diveT > 0) return;
    const t = ch.translation(_t as RAPIER_T.Vector);
    this.diveX = t.x;
    this.diveY = t.y;
    this.diveZ = t.z;
    this.diveT = 2.2;
    this.swallowed++;
    dive(ctx);
    if (!this.overlay && typeof document !== 'undefined') {
      const d = document.createElement('div');
      d.className = 'maw-dive keep';
      d.style.cssText =
        'position:fixed;inset:0;pointer-events:none;z-index:60;opacity:0;background:radial-gradient(circle at 50% 45%, rgba(10,40,60,0.55) 0%, rgba(2,10,18,0.92) 38%, #000 70%);';
      document.body.appendChild(d);
      this.overlay = d;
    }
    _p.set(t.x, t.y, t.z);
    ctx.events.emit('maw.swallow', { position: _p, kind: 'player' });
  }

  private updateDive(dt: number): void {
    const o = this.overlay;
    if (this.diveT > 0) {
      this.diveT -= this.ctx.engine.realDt || dt;
      if (o) o.style.opacity = String(Math.min(1, (2.2 - this.diveT) / 0.4));
      if (this.diveT <= 0) this.finishDive();
    } else if (o && o.style.opacity !== '0') {
      const v = Math.max(0, parseFloat(o.style.opacity) - dt * 1.5);
      o.style.opacity = v < 0.02 ? '0' : String(v);
    }
  }

  /** Out of the Blowhole: 300 m up, slow-mo, the camera snaps. */
  private finishDive(): void {
    const ctx = this.ctx;
    this.diveT = 0;
    const ch = ctx.vehicle.chassis;
    if (!ch) return;
    const B = this.blow;
    _t.x = B.x + (Math.random() - 0.5) * 10;
    _t.y = B.y + 6;
    _t.z = B.z + (Math.random() - 0.5) * 10;
    const a = Math.random() * Math.PI * 2;
    _lv.x = Math.cos(a) * 6;
    _lv.y = MC.blowhole.playerUp;
    _lv.z = Math.sin(a) * 6;
    try {
      ch.setTranslation(_t, true);
      ch.setLinvel(_lv, true);
      ch.setAngvel({ x: (Math.random() - 0.5) * 2, y: (Math.random() - 0.5) * 1.5, z: (Math.random() - 0.5) * 2 }, true);
    } catch {
      return;
    }
    try {
      ctx.cameraRig.snap();
    } catch {
      /* camera busy */
    }
    B.column(this.now, true);
    ctx.game.holdTimeScale('maw', 0.45);
    this.slowT = 1.4;
    _ev.set(_t.x, _t.y + 40, _t.z);
    ctx.events.emit('bigMoment', { position: _ev.clone(), score: 1, kind: 'maw.spit', subject: ctx.vehicle.object, radius: 60 });
    ctx.events.emit('toast', { text: B.dist > 0 ? `🌀 Spat out of the Blowhole ${(B.dist / 1000).toFixed(1)} km away` : '🌀 Spat back out of the throat', ms: 3200 });
  }

  // ─────────────────────────────── blasts ───────────────────────────────

  private onBlast(p: THREE.Vector3, radius: number): void {
    if (!this.alive || this.spinE < 0.2) return;
    const s = this.shape;
    const dx = p.x - s.cx, dz = p.z - s.cz;
    const r = Math.sqrt(dx * dx + dz * dz);
    if (r > s.R) return;
    const ctx = this.ctx;
    // a nuke / meteor in the throat: it bites back
    if (radius >= MC.biteRadius && r < s.r0 + 80 + radius * 0.3 && p.y < s.still + 40 && !this.biteNext) {
      this.biteNext = true;
      const n = this.blow.flush(this.now);
      this.blow.column(this.now - 10, true);
      _v2.set(s.cx, s.still, s.cz);
      _v.set(0, -90, 0);
      try {
        ctx.fx.waterImpact?.({ position: _v2, velocity: _v, size: 40, cls: 'cataclysm', waterY: s.still, events: false, source: 'maw.bite' });
      } catch {
        /* fx down */
      }
      ctx.events.emit('toast', { text: `🌀 The Maw bites back${n ? `: ${n} things fly out of the Blowhole` : ''} and slams shut`, ms: 3200 });
      this.close(3);
      return;
    }
    // anything else exploding in the funnel throws a spray burst along the wall
    if (this.sprayT > 0) return;
    this.sprayT = 0.3;
    const rr = r || 1;
    const vt = vTangent(this.gamma, rr, MC.vtMax) * this.dirSign;
    _v.set((-dz / rr) * vt, -35, (dx / rr) * vt);
    _v2.set(p.x, 0, p.z);
    try {
      ctx.fx.waterImpact?.({ position: _v2, velocity: _v, size: Math.min(12, 2 + radius / 3), cls: 'big', waterY: surfaceY(s, p.x, p.z), events: false, source: 'maw.spray' });
    } catch {
      /* fx down */
    }
  }

  // ─────────────────────────────── hooks ───────────────────────────────

  /** terrain.waterInfo: inside the rim the funnel wall is the surface (a little under it), the flow is the current. */
  private readonly waterFn = (x: number, z: number, out: WaterInfo): void => {
    const s = this.shape;
    const spin = this.spinE;
    if (spin <= 0.001) return;
    const dx = x - s.cx, dz = z - s.cz;
    const r2 = dx * dx + dz * dz;
    if (r2 > s.R * s.R * 1.04) return;
    if (out.kind !== 'none' && out.bodyId !== this.bodyId) return;
    const g = out.ground;
    if (out.kind === 'none' && !(g < s.still - 0.5)) return; // an islet stays land
    const r = Math.sqrt(r2) || 0.01;
    const level = surfaceY(s, x, z) - MC.sinkBelowWall * Math.min(1, Math.max(0, (s.R - r) / (0.08 * s.R)));
    const depth = g === g ? level - g : 60;
    if (depth <= 0.05) {
      out.kind = 'none';
      out.level = NaN;
      out.depth = 0;
      out.bodyId = '';
      return;
    }
    out.kind = this.kind;
    out.bodyId = this.bodyId;
    out.level = level;
    out.depth = depth;
    const vt = vTangent(this.gamma, r, MC.vtMax) * spin;
    const vin = (MC.inflow[0] + (MC.inflow[1] - MC.inflow[0]) * Math.max(0, 1 - r / s.R)) * spin;
    const ix = -dx / r, iz = -dz / r;
    out.flowX = -iz * this.dirSign * vt + ix * vin;
    out.flowZ = ix * this.dirSign * vt + iz * vin;
  };

  /** Tyre grip on the funnel wall (thin-ice grip layer: > 0 wins, drag 0): a racing film of water, not a lake. */
  private readonly grip = (x: number, y: number, z: number): number => {
    const s = this.shape;
    if (this.spinE < 0.2) return 0;
    const dx = x - s.cx, dz = z - s.cz;
    if (dx * dx + dz * dz > s.R * s.R * 1.02) return 0;
    const surf = surfaceY(s, x, z);
    return Math.abs(y - surf) < 2.5 ? MC.wallGrip : 0;
  };

  // ─────────────────────────────── misc ───────────────────────────────

  private shift(dx: number, dz: number): void {
    const s = this.shape;
    s.cx -= dx;
    s.cz -= dz;
    s.bx -= dx;
    s.bz -= dz;
    this.lakeX -= dx;
    this.lakeZ -= dz;
    this.placedBX -= dx;
    this.placedBZ -= dz;
    this.diveX -= dx;
    this.diveZ -= dz;
    this.blow.shift(dx, dz);
    this.drain.shift(dx, dz);
  }

  status(): MawStatus {
    const o = this.ctx.origin.offset;
    const s = this.shape;
    const B = this.blow;
    return {
      phase: this.phase,
      size: this.alive ? this.size : null,
      water: this.alive ? this.bodyId : '',
      ax: Math.round(this.ax),
      az: Math.round(this.az),
      R: Math.round(s.R),
      depth: Math.round(s.D),
      spin: Math.round(this.spinE * 100) / 100,
      captured: this.capN,
      ships: this.shipN,
      swallowed: this.swallowed,
      ejected: B.ejected,
      queued: B.queued,
      caught: this.caught,
      blowhole: this.alive ? { on: B.on, ax: Math.round(B.x + o.x), az: Math.round(B.z + o.z), km: Math.round(B.dist / 100) / 10, bearing: Math.round(B.bearing), bursts: B.bursts } : null,
      drain: this.drain.on ? { on: true, refilling: this.drain.refilling, depth: Math.round(this.drain.bD * 10) / 10, target: Math.round(this.drain.target), props: this.drain.propsShown } : null,
      spout: this.spoutId >= 0 ? Math.round(this.spoutT) : 0,
      bolts: this.bolts,
      colliderBuilds: this.collider.builds,
    };
  }

  dispose(): void {
    this.endNow();
    this.view.dispose();
    this.drain.dispose();
    this.voice.dispose();
    this.overlay?.remove();
    this.overlay = null;
    if (MAW_WATER.fn === this.waterFn) MAW_WATER.fn = null;
  }
}
