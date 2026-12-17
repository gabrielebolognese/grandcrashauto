import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { BodyInterpolator, G, RAPIER, groups } from '../../core/Physics';
import { reportError } from '../../core/debugOverlay';
import { len2 } from '../../core/math';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import type { Handoff } from '../../game/registry';
import type { TrackedPlane } from '../../plane/types';
import type { DestructibleHandle } from '../damage/types';
import { missileSystem } from '../weapons/compat';
import { POWER_ACTION } from '../god/GodMenu';
import { playerBody } from '../god-strings/Ends';
import { PT } from './config';
import {
  flatQuat,
  headingToYaw,
  makeRing,
  mapPoint,
  radial,
  refresh,
  relRot,
  side,
  twin,
  uprightQuat,
  yawToHeading,
  type Pair,
  type Ring,
  type Which,
} from './Rings';
import { GHOST_SLOT, RING_SLOTS, RingMesh } from './RingMesh';
import { PortalSound } from './Sound';
import { PortalView } from './PortalView';
import { HalfThrough } from './HalfThrough';

export const PLACE_ACTION = 'portals.place';
/** Tracked candidate bodies (all rings). */
const CAP = 192;
const TRANSIT = 32;
const QUERY = groups(G.ALL, G.PROP | G.PARKED | G.PLAYER | G.NPC | G.DEBRIS | G.PLANE);
const AIM = groups(G.ALL, G.WORLD | G.PROP | G.PARKED | G.NPC | G.DEBRIS | G.PLANE);
const SOLID: readonly ('building' | 'structure' | 'wonder' | 'tree')[] = ['building', 'structure', 'wonder', 'tree'];
/** Colours per pair: A (warm), B (cool). */
const COLORS: readonly [number, number][] = [
  [0xff7a1a, 0x1ad6c8],
  [0xff4a5a, 0x3aa8ff],
  [0xffc23a, 0x5affa0],
];

export type PlaceStyle = 'upright' | 'flat' | 'down';

export interface PlaceOpts {
  /** Radius (m), default the current size. */
  r?: number;
  style?: PlaceStyle;
  /** Upright: facing this compass heading (deg); default facing the camera. */
  heading?: number;
  /** Explicit quaternion (wins over style / heading). */
  quat?: THREE.Quaternion;
  quiet?: boolean;
}

export interface RingInfo {
  id: number;
  pair: number;
  which: Which;
  /** ABSOLUTE centre. */
  ax: number;
  ay: number;
  az: number;
  r: number;
  open: boolean;
  hole: boolean;
  /** Normal: compass heading (deg) when upright, 'up' / 'down' when flat. */
  facing: string;
}

/** ctx.features.portals (T2-N07). */
export interface PortalsApi {
  readonly rings: RingInfo[];
  readonly size: number;
  /** Place / move ring a or b of the newest pair ('next' = the key rule: A, then B, then the older one) at a LOCAL point. */
  place(which: Which | 'next', pos: THREE.Vector3, o?: PlaceOpts): string;
  /** A new pair (the next placement is its A). */
  newPair(): string;
  shut(id: number | 'nearest' | Which): string;
  open(id: number | 'nearest' | Which): string;
  clear(): string;
  /** Passes of the infinite drop running through ring `id` (0 = none). */
  loopOf(id: number): number;
  setSize(r: number): string;
}

interface Transit {
  h: number;
  ring: number;
  vx: number;
  vy: number;
  vz: number;
  wx: number;
  wy: number;
  wz: number;
  t: number;
}

const _t = { x: 0, y: 0, z: 0 };
const _r = { x: 0, y: 0, z: 0, w: 1 };
const _v = { x: 0, y: 0, z: 0 };
const _w = { x: 0, y: 0, z: 0 };
const _qp = { x: 0, y: 0, z: 0, w: 1 };
const _cen = { x: 0, y: 0, z: 0 };
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _c = new THREE.Vector3();
const _d = new THREE.Vector3();
const _p = new THREE.Vector3();
const _pv = new THREE.Vector3();
const _pw = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _rel = new THREE.Quaternion();
const _y2z = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), Math.PI / 2);
const _hits: DestructibleHandle[] = [];
const _seg = { center: new THREE.Vector3(), half: new THREE.Vector3(), quat: new THREE.Quaternion() };

/**
 * T2-N07 · Wormhole gates: the system. Up to 3 pairs of rings anywhere (LOCAL pose + ABSOLUTE x/z, saved). Each ring
 * polls a cylinder around its disc at 20 Hz for dynamic bodies (one shared candidate table, prev positions in
 * Float64Arrays); every fixed step a candidate whose path p0→p1 crosses an open disc (or rolls onto a hole) is moved
 * through: pose, linear and angular velocity turned by twin × flip × ring⁻¹, offsets scaled by the size ratio, pushed
 * clear of the exit disc. You cross in any playable (car / plane through their body, the rest through
 * `control.active.place`); far exits warp you (G02) and queue other bodies until you get there. Shutting a ring is a
 * guillotine; a flat ring under a face-down twin is the infinite drop.
 */
export class Portals implements FeatureSystem, PortalsApi {
  readonly name = 'portals';
  private readonly pairs: Pair[] = [];
  private serial = 0;
  private pairSerial = 0;
  size = PT.size;
  readonly mesh: RingMesh;
  readonly view: PortalView;
  readonly sound: PortalSound;
  readonly half: HalfThrough;
  private readonly phone: boolean;
  private clock = 0;
  private time = 0;
  private crossings = 0;
  // ── candidate table ──
  private readonly hnd = new Float64Array(CAP).fill(NaN);
  private readonly px = new Float64Array(CAP);
  private readonly py = new Float64Array(CAP);
  private readonly pz = new Float64Array(CAP);
  private readonly seen = new Float64Array(CAP);
  private readonly cool = new Float64Array(CAP);
  private hi = 0;
  private readonly slotOf = new Map<number, number>();
  // ── poll scratch ──
  private readonly qCols = new Float64Array(257);
  private qN = 0;
  private readonly qCb = (c: RAPIER_T.Collider): boolean => {
    this.qCols[this.qN++] = c.handle;
    return this.qN < 256;
  };
  private readonly shapes = new Map<number, { s: RAPIER_T.Cylinder; r: number; h: number }>();
  // ── the player (non-body playables) ──
  private readonly pPrev = new THREE.Vector3();
  private pValid = false;
  private pCool = 0;
  private readonly ho: Handoff = { position: new THREE.Vector3(), velocity: new THREE.Vector3(), yaw: 0, pitch: 0, agl: 0, grounded: true };
  private warping = false;
  // ── in transit (far exits) ──
  private readonly transit: Transit[] = [];
  // ── snap set (BodyInterpolator hook) ──
  private readonly snapped = new Set<number>();
  // ── meteors ──
  private readonly met = new Map<number, { x: number; y: number; z: number; t: number }>();
  private metT = 0;
  // ── loop / camera ──
  private loopK = 0;
  private fov = 0;
  private slowT = -1;
  // ── input ──
  private keyDown = false;
  private keyT = 0;
  private keyUsed = false;
  private keyFlat = false;
  private padDown = false;
  private padT = 0;
  private padUsed = false;
  private chip: HTMLDivElement | null = null;
  private chipT = 0;
  private chipSig = '';
  private ray: RAPIER_T.Ray | null = null;
  private readonly offs: (() => void)[] = [];
  private readonly onWheel = (e: WheelEvent) => this.wheel(e);
  private saveT = -1;
  private readonly store: { data: { pairs: number[][][] }; update(fn: (d: { pairs: number[][][] }) => void): void };

  constructor(readonly ctx: GameContext) {
    this.phone = typeof window !== 'undefined' && !!window.matchMedia?.('(pointer: coarse)').matches;
    this.mesh = new RingMesh(ctx, Math.max(4, this.phone ? PT.cracklePhone : PT.crackle));
    this.view = new PortalView(ctx, this.phone);
    this.sound = new PortalSound(ctx);
    this.half = new HalfThrough(ctx);
    this.store = ctx.save.feature('portals', { pairs: [] as number[][][] });
    ctx.input.registerAction(PLACE_ACTION, {
      label: 'Portal: place ring A / B (Shift = flat hole, wheel = size, hold = shut / reopen the nearest)',
      keys: ['Digit7'],
      modes: 'all',
    });
    ctx.ui.addButton({
      id: 'portals.placeB',
      slot: 'context',
      label: 'Place B',
      icon: '🌀',
      modes: 'all',
      priority: 20,
      touchOnly: true,
      visible: () => {
        const p = this.current();
        return !!p && !!p.a && !p.b;
      },
      onPress: () => this.toast(this.placeAhead('upright')),
    });
    ctx.ui.addButton({
      id: 'portals.eject',
      slot: 'context',
      label: 'EJECT',
      icon: '🚀',
      modes: 'all',
      priority: 22,
      touchOnly: true,
      visible: () => this.loopingPair() !== null,
      onPress: () => this.toast(this.eject()),
    });
  }

  init(): void {
    const ctx = this.ctx;
    this.mesh.init();
    this.view.init();
    this.half.init();
    const ev = ctx.events;
    this.offs.push(
      ev.on('originShift', (e) => this.shift(e.delta.x, e.delta.z)),
      ev.on('physicsBudget.cleanup', () => this.forgetBodies()),
      ev.on('qualityChanged', () => this.view.quality()),
    );
    window.addEventListener('wheel', this.onWheel, { capture: true, passive: false });
    BodyInterpolator.snap = this.snapped;
    this.restore();
  }

  // ─────────────────────────────── API ───────────────────────────────
  get rings(): RingInfo[] {
    const out: RingInfo[] = [];
    for (const p of this.pairs) for (const r of [p.a, p.b]) if (r) out.push(this.info(r));
    return out;
  }

  private info(r: Ring): RingInfo {
    const ny = r.n.y;
    const facing = ny > 0.9 ? 'up' : ny < -0.9 ? 'down' : `${Math.round(yawToHeading(Math.atan2(r.n.x, r.n.z)))}`;
    return { id: r.id, pair: r.pair.id, which: r.which, ax: Math.round(r.ax), ay: Math.round(r.pos.y), az: Math.round(r.az), r: Math.round(r.r), open: r.openTo > 0.5, hole: r.hole, facing };
  }

  private current(): Pair | null {
    return this.pairs.length ? this.pairs[this.pairs.length - 1] : null;
  }

  private allRings(out: Ring[]): Ring[] {
    out.length = 0;
    for (const p of this.pairs) {
      if (p.a) out.push(p.a);
      if (p.b) out.push(p.b);
    }
    return out;
  }
  private readonly ringList: Ring[] = [];

  setSize(r: number): string {
    this.size = THREE.MathUtils.clamp(r, PT.minSize, PT.maxSize);
    this.chipT = 1.6;
    this.used();
    return `🌀 ring size ${Math.round(this.size)} m`;
  }

  newPair(quiet = false): string {
    const max = Math.max(1, Math.min(3, this.phone ? PT.maxPairsPhone : PT.maxPairs));
    while (this.pairs.length >= max) this.removePair(this.pairs[0]);
    const p: Pair = { id: ++this.pairSerial, a: null, b: null, born: this.clock, crossings: 0, loopPasses: 0, loopAt: -1e9, nextMove: 'a' };
    this.pairs.push(p);
    if (!quiet) this.used();
    return `🌀 new portal pair #${p.id}: the next ring is its A`;
  }

  private removePair(p: Pair): void {
    const k = this.pairs.indexOf(p);
    if (k >= 0) this.pairs.splice(k, 1);
    for (const r of [p.a, p.b]) if (r) this.dropRing(r);
    p.a = p.b = null;
    this.dirty();
  }

  private dropRing(r: Ring): void {
    this.mesh.hideRing(r.slot);
    this.mesh.discAt(r.slot, _a, _q, 0, 0, 0, 0, 0, 0, false);
    this.shapes.delete(r.id);
  }

  private freeSlot(): number {
    for (let s = 0; s < RING_SLOTS; s++) {
      let used = false;
      for (const p of this.pairs) if (p.a?.slot === s || p.b?.slot === s) used = true;
      if (!used) return s;
    }
    return -1;
  }

  place(which: Which | 'next', pos: THREE.Vector3, o?: PlaceOpts): string {
    if (!Number.isFinite(pos.x + pos.y + pos.z)) return 'error: no point there';
    let p = this.current();
    if (!p) {
      this.newPair();
      p = this.current()!;
    }
    let w: Which;
    if (which === 'next') {
      if (!p.a) w = 'a';
      else if (!p.b) w = 'b';
      else w = p.nextMove;
    } else w = which;
    const r = THREE.MathUtils.clamp(o?.r ?? this.size, PT.minSize, PT.maxSize);
    let ring = w === 'a' ? p.a : p.b;
    const moved = !!ring;
    if (!ring) {
      const slot = this.freeSlot();
      if (slot < 0) return 'error: no free ring slot';
      ring = makeRing(++this.serial, w, p, slot, this.clock);
      if (w === 'a') p.a = ring;
      else p.b = ring;
    } else {
      ring.born = this.clock;
      ring.flash = 1;
      ring.tiltT = -1;
    }
    ring.r = r;
    ring.open = moved ? ring.open : 0;
    ring.openTo = 1;
    ring.pos.copy(pos);
    // orientation
    const style = o?.style ?? 'upright';
    if (o?.quat) ring.quat.copy(o.quat);
    else if (style === 'flat') flatQuat(true, this.camYaw(), ring.quat);
    else if (style === 'down') flatQuat(false, this.camYaw(), ring.quat);
    else {
      const yaw = o?.heading !== undefined && Number.isFinite(o.heading) ? headingToYaw(o.heading) : this.camYaw() + Math.PI;
      uprightQuat(yaw, ring.quat);
    }
    refresh(ring, this.ctx.origin.offset);
    ring.hole = ring.n.y > 0.9 && pos.y - this.groundAt(pos.x, pos.z) < PT.holeAgl;
    this.shapes.delete(ring.id);
    ring.pollT = 0;
    if (p.a && p.b) p.nextMove = w === 'a' ? 'b' : 'a';
    if (!o?.quiet) {
      this.sound.open();
      this.used();
    }
    this.dirty();
    this.ctx.events.emit('vibrate', { pattern: [15, 25, 15] });
    this.ctx.events.emit('portals.placed', { id: ring.id, pair: p.id, which: w, position: pos.clone(), radius: r });
    const ab = w.toUpperCase();
    const how = ring.hole ? 'a hole' : ring.n.y > 0.9 ? 'flat' : ring.n.y < -0.9 ? 'face-down' : 'upright';
    const tw = twin(ring);
    const next = !tw ? ` · now ring ${w === 'a' ? 'B' : 'A'}` : '';
    return `🌀 ring ${ab}${this.pairs.length > 1 ? ` (pair #${p.id})` : ''} ${moved ? 'moved' : 'open'} · ${Math.round(r)} m · ${how}${next}`;
  }

  shut(id: number | 'nearest' | Which): string {
    const r = this.pick(id);
    if (!r) return 'error: no ring to shut';
    if (r.openTo < 0.5) return `ring ${r.which.toUpperCase()} is already shut`;
    r.openTo = 0;
    const cut = this.guillotine(r);
    this.sound.shut(cut > 0);
    this.used();
    this.dirty();
    return cut > 0 ? `✂ ring ${r.which.toUpperCase()} snapped shut: ${cut} thing${cut === 1 ? '' : 's'} cut in two` : `✂ ring ${r.which.toUpperCase()} shut (hold again to reopen)`;
  }

  open(id: number | 'nearest' | Which): string {
    const r = this.pick(id, true);
    if (!r) return 'error: no ring to open';
    r.openTo = 1;
    r.flash = 1;
    this.sound.open();
    this.used();
    this.dirty();
    return `🌀 ring ${r.which.toUpperCase()} open`;
  }

  clear(): string {
    const n = this.pairs.length;
    while (this.pairs.length) this.removePair(this.pairs[0]);
    this.releaseTransit();
    this.dirty();
    return n ? `🌀 ${n} portal pair${n === 1 ? '' : 's'} closed` : 'no portals';
  }

  loopOf(id: number): number {
    for (const p of this.pairs) if (p.a?.id === id || p.b?.id === id) return this.isLoop(p) ? p.loopPasses : 0;
    return 0;
  }

  /** The ring by id, 'a' / 'b' of the newest pair, or the nearest to the camera (shut ones only when wantShut). */
  private pick(id: number | 'nearest' | Which, wantShut = false): Ring | null {
    const rings = this.allRings(this.ringList);
    if (typeof id === 'number') return rings.find((r) => r.id === id) ?? null;
    if (id === 'a' || id === 'b') {
      const p = this.current();
      return (id === 'a' ? p?.a : p?.b) ?? null;
    }
    const cam = this.ctx.engine.camera.getWorldPosition(_a);
    let best: Ring | null = null;
    let bd = Infinity;
    for (const r of rings) {
      if (wantShut ? r.openTo > 0.5 : r.openTo < 0.5) continue;
      const d = cam.distanceTo(r.pos) - r.r;
      if (d < bd) {
        bd = d;
        best = r;
      }
    }
    return best;
  }

  private used(): void {
    this.ctx.features.god?.usePower?.('portals');
  }

  toast(r: string): void {
    if (!r) return;
    this.ctx.events.emit('toast', { text: r.startsWith('error: ') ? r.slice(7) : r, ms: 2000 });
  }

  // ─────────────────────────────── placement ───────────────────────────────
  private camYaw(): number {
    const d = this.ctx.engine.camera.getWorldDirection(_d);
    if (d.x * d.x + d.z * d.z < 1e-6) return 0;
    return Math.atan2(d.x, d.z);
  }

  groundAt(x: number, z: number): number {
    try {
      const g = this.ctx.world.groundHeightAt(x, z);
      return Number.isFinite(g) ? g : 0;
    } catch {
      return 0;
    }
  }

  /** Where you are (LOCAL): your body, the playable's focus, else the camera. */
  me(out: THREE.Vector3): THREE.Vector3 {
    const b = playerBody(this.ctx);
    if (b) {
      const t = b.translation(_t);
      return out.set(t.x, t.y, t.z);
    }
    const f = this.ctx.control?.active?.focus;
    if (f) return out.copy(f);
    return this.ctx.engine.camera.getWorldPosition(out);
  }

  /**
   * The placement under the crosshair: point + style (LOCAL) → out / returns the style and fills q. Upright rings
   * stand on what you aim at (their rim touching it), flush against walls; flat = a hole on the ground / face-down when
   * aimed at the sky; nothing hit = aimDefault ahead.
   */
  aimPose(flat: boolean, r: number, out: THREE.Vector3, q: THREE.Quaternion): void {
    const ctx = this.ctx;
    const cam = ctx.engine.camera;
    const o = cam.getWorldPosition(_b);
    const dir = cam.getWorldDirection(_c);
    let dist = PT.aimDefault;
    let hit = false;
    let nx = 0, ny = 1, nz = 0;
    try {
      if (!this.ray) this.ray = new RAPIER.Ray({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 1 });
      const ray = this.ray;
      ray.origin.x = o.x;
      ray.origin.y = o.y;
      ray.origin.z = o.z;
      ray.dir.x = dir.x;
      ray.dir.y = dir.y;
      ray.dir.z = dir.z;
      const me = playerBody(ctx);
      const h = ctx.physics.world.castRayAndGetNormal(ray, PT.aimRange, true, undefined, AIM, undefined, me ?? undefined);
      if (h) {
        dist = h.timeOfImpact;
        hit = true;
        nx = h.normal.x;
        ny = h.normal.y;
        nz = h.normal.z;
      }
    } catch {
      /* no physics yet */
    }
    out.copy(o).addScaledVector(dir, dist);
    if (!hit) {
      // the ray missed every collider: the terrain / water under the point still counts
      const g = this.groundAt(out.x, out.z);
      if (out.y < g) {
        // march back to the surface
        let lo = 0, hi = dist;
        for (let i = 0; i < 14; i++) {
          const m = (lo + hi) / 2;
          const y = o.y + dir.y * m;
          if (y < this.groundAt(o.x + dir.x * m, o.z + dir.z * m)) hi = m;
          else lo = m;
        }
        out.copy(o).addScaledVector(dir, hi);
        hit = true;
        nx = 0;
        ny = 1;
        nz = 0;
      }
    }
    const yaw = Math.atan2(dir.x, dir.z);
    if (flat) {
      if (hit && ny > 0.5) {
        out.y += 0.08;
        flatQuat(true, yaw, q);
      } else if (!hit && dir.y > 0.15) flatQuat(false, yaw, q);
      else flatQuat(true, yaw, q);
      return;
    }
    if (hit && Math.abs(ny) < 0.6) {
      // a wall: flush on it, facing out of it
      out.x += nx * 0.4;
      out.y += ny * 0.4;
      out.z += nz * 0.4;
      uprightQuat(Math.atan2(nx, nz), q);
      const g = this.groundAt(out.x, out.z);
      if (out.y - r < g) out.y = g + r * PT.standLift;
      return;
    }
    uprightQuat(yaw + Math.PI, q);
    if (hit) out.y += r * PT.standLift;
    else {
      const g = this.groundAt(out.x, out.z);
      if (out.y - r < g) out.y = g + r * PT.standLift;
    }
  }

  /** The key / button placement: the crosshair, 'next' ring. */
  placeAhead(style: PlaceStyle): string {
    // tapping while something falls through the infinite drop = EJECT
    if (this.loopingPair()) return this.eject();
    const q = _q2;
    this.aimPose(style !== 'upright', this.size, _p, q);
    return this.place('next', _p.clone(), { quat: q.clone(), style });
  }

  /** A ring right in front of you (phone card "Ring here": 3 radii ahead, upright facing you; flat = a hole). */
  placeHere(style: PlaceStyle): string {
    const me = this.me(_p);
    const yaw = this.camYaw();
    const r = this.size;
    const k = style === 'flat' ? r * 1.6 + 10 : r * 2.5 + 20;
    _a.set(me.x + Math.sin(yaw) * k, 0, me.z + Math.cos(yaw) * k);
    const g = this.groundAt(_a.x, _a.z);
    if (style === 'flat') _a.y = g + 0.08;
    else _a.y = Math.max(g + r * PT.standLift, me.y);
    return this.place('next', _a.clone(), { style });
  }

  /** "Ring in the sky above me": face-down skyAlt above you. */
  placeSky(alt = PT.skyAlt): string {
    const me = this.me(_p);
    return this.place('next', _a.set(me.x, Math.max(me.y, this.groundAt(me.x, me.z)) + alt, me.z).clone(), { style: 'down' });
  }

  /** The infinite drop: a hole in front of you and its twin face-down dropGap above it. */
  drop(gap = PT.dropGap): string {
    this.newPair();
    const me = this.me(_p);
    const yaw = this.camYaw();
    const r = Math.max(this.size, 18);
    const k = r * 1.8 + 12;
    _a.set(me.x + Math.sin(yaw) * k, 0, me.z + Math.cos(yaw) * k);
    const g = this.groundAt(_a.x, _a.z);
    _a.y = g + 0.08;
    this.place('a', _a.clone(), { style: 'flat', r });
    _a.y = g + Math.max(40, gap);
    this.place('b', _a.clone(), { style: 'down', r, quiet: true });
    return `🕳 infinite drop: a hole ${Math.round(k)} m ahead, its twin ${Math.round(Math.max(40, gap))} m above · fall in · tap 7 / 🚀 to fire it sideways`;
  }

  // ─────────────────────────────── loops ───────────────────────────────
  /** Two flat rings, one facing up under one facing down, close enough: whatever falls in falls forever. */
  private isLoop(p: Pair): boolean {
    const a = p.a, b = p.b;
    if (!a || !b || a.tiltT >= 0 || b.tiltT >= 0) return false;
    if (Math.abs(a.n.y) < 0.95 || Math.abs(b.n.y) < 0.95 || a.n.y * b.n.y > -0.9) return false;
    const lo = a.n.y > 0 ? a : b;
    const up = lo === a ? b : a;
    if (up.pos.y <= lo.pos.y) return false;
    if (up.pos.y - lo.pos.y > PT.loopMaxGap) return false;
    return len2(up.pos.x - lo.pos.x, up.pos.z - lo.pos.z) < Math.max(lo.r, up.r);
  }

  private loopingPair(): Pair | null {
    for (const p of this.pairs) if (p.loopPasses > 0 && this.isLoop(p)) return p;
    return null;
  }

  /** Tilt the upper ring of the infinite drop to face the camera's heading: what falls through comes out sideways. */
  eject(): string {
    const p = this.loopingPair() ?? this.pairs.find((x) => this.isLoop(x)) ?? null;
    if (!p || !p.a || !p.b) return 'error: no infinite drop running';
    const up = p.a.n.y < 0 ? p.a : p.b;
    up.tiltFrom.copy(up.quat);
    uprightQuat(this.camYaw(), up.tiltTo);
    up.tiltT = 0;
    up.flash = 1;
    this.sound.open();
    const passes = p.loopPasses;
    p.loopPasses = 0;
    this.used();
    return `🚀 EJECT: the top ring swings to face where you look${passes ? ` (${passes} passes in)` : ''}`;
  }

  // ─────────────────────────────── candidates ───────────────────────────────
  private track(b: RAPIER_T.RigidBody): number {
    const h = b.handle;
    let i = this.slotOf.get(h);
    if (i !== undefined) {
      this.seen[i] = this.time;
      return i;
    }
    for (let k = 0; k < CAP; k++) {
      if (this.hnd[k] === this.hnd[k]) continue;
      const t = b.translation(_t);
      this.hnd[k] = h;
      this.px[k] = t.x;
      this.py[k] = t.y;
      this.pz[k] = t.z;
      this.seen[k] = this.time;
      this.cool[k] = 0;
      this.slotOf.set(h, k);
      if (k >= this.hi) this.hi = k + 1;
      return k;
    }
    return -1;
  }

  private untrack(i: number): void {
    const h = this.hnd[i];
    if (h === h) this.slotOf.delete(h);
    this.hnd[i] = NaN;
  }

  private forgetBodies(): void {
    for (let i = 0; i < this.hi; i++) this.untrack(i);
    this.hi = 0;
    this.slotOf.clear();
    this.releaseTransit();
    this.met.clear();
  }

  /** 20 Hz per ring: every dynamic body in a cylinder around the disc joins the candidate table. */
  private poll(r: Ring): void {
    const ctx = this.ctx;
    const world = ctx.physics.world;
    const rad = r.r + PT.queryPad;
    const hh = Math.max(4, PT.queryDepth);
    let sh = this.shapes.get(r.id);
    if (!sh || sh.r !== rad || sh.h !== hh) {
      sh = { s: new RAPIER.Cylinder(hh, rad), r: rad, h: hh };
      this.shapes.set(r.id, sh);
    }
    _q.copy(r.quat).multiply(_y2z);
    _qp.x = _q.x;
    _qp.y = _q.y;
    _qp.z = _q.z;
    _qp.w = _q.w;
    _cen.x = r.pos.x;
    _cen.y = r.pos.y;
    _cen.z = r.pos.z;
    this.qN = 0;
    try {
      world.intersectionsWithShape(_cen, _qp, sh.s, this.qCb, RAPIER.QueryFilterFlags.EXCLUDE_SENSORS, QUERY);
    } catch (err) {
      reportError('[portals] ring query failed', err);
      return;
    }
    const skip = this.skipBody();
    for (let k = 0; k < this.qN; k++) {
      const c = world.getCollider(this.qCols[k]);
      const b = c?.parent();
      if (!b || !b.isDynamic() || !b.isEnabled()) continue;
      if (skip === b.handle) continue;
      this.track(b);
    }
  }

  /** In foot / hero / other modes your own body crosses through the playable (not as a body). */
  private skipBody(): number {
    const m = this.ctx.game.mode;
    if (m === 'car' || m === 'plane') return NaN;
    const b = playerBody(this.ctx);
    return b ? b.handle : NaN;
  }

  // ─────────────────────────────── fixed step: crossings ───────────────────────────────
  fixedUpdate(dt: number): void {
    this.snapped.clear();
    this.time += dt;
    if (!this.pairs.length) return;
    const ctx = this.ctx;
    const world = ctx.physics.world;
    const rings = this.allRings(this.ringList);
    // polls
    const every = 1 / Math.max(1, PT.pollHz);
    for (const r of rings) {
      if (r.openTo < 0.5) continue;
      r.pollT -= dt;
      if (r.pollT <= 0) {
        r.pollT = every;
        this.poll(r);
      }
    }
    // the player
    const mode = ctx.game.mode;
    const pb = mode === 'car' || mode === 'plane' ? playerBody(ctx) : null;
    if (pb && pb.isDynamic()) this.track(pb);
    else if (mode !== 'car' && mode !== 'plane') this.playerPoint();
    else this.pValid = false;
    const skip = this.skipBody();
    // every candidate
    for (let i = 0; i < this.hi; i++) {
      const h = this.hnd[i];
      if (!(h === h)) continue;
      const b = world.getRigidBody(h);
      if (!b || !b.isEnabled() || h === skip || this.time - this.seen[i] > 0.3) {
        this.untrack(i);
        continue;
      }
      const t = b.translation(_t);
      const x0 = this.px[i], y0 = this.py[i], z0 = this.pz[i];
      this.px[i] = t.x;
      this.py[i] = t.y;
      this.pz[i] = t.z;
      if (this.cool[i] > this.time) continue;
      const v = b.linvel(_v);
      const isMe = pb !== null && b.handle === pb.handle;
      let done = false;
      for (const r of rings) {
        const k = this.test(r, x0, y0, z0, t.x, t.y, t.z, v.x, v.y, v.z);
        if (k === 0) continue;
        const to = twin(r);
        if (!to) break;
        this.crossBody(b, i, r, to, k, isMe, 0);
        done = true;
        break;
      }
      if (done) continue;
      // predictive: will the coming step go through a disc that sits on something solid (a hole on the ground, a
      // ring flush on a wall)? Then carry it now, a step ahead, before the collider stops it.
      const nx = t.x + v.x * dt, ny = t.y + v.y * dt, nz = t.z + v.z * dt;
      const tx = t.x, ty = t.y, tz = t.z;
      for (const r of rings) {
        if (this.test(r, tx, ty, tz, nx, ny, nz, v.x, v.y, v.z) !== 1) continue;
        const to = twin(r);
        if (!to) break;
        this.crossBody(b, i, r, to, 1, isMe, dt);
        break;
      }
    }
    // C03 ragdolls + C05 animals (not Rapier bodies), people standing on a hole
    if (PT.softBodies) this.softPass(dt);
    // in-transit bodies come out when you get near their ring
    if (this.transit.length) this.transitStep();
  }

  // ─────────────────────────────── soft bodies (T2-N07-b) ───────────────────────────────
  private readonly passOut = { m: new THREE.Matrix4(), dv: new THREE.Vector3() };
  private softN = 0;
  private holeT = 0;

  /** Verlet ragdolls (C03) and animals (C05) ask softVisit per body; people on a hole are knocked into it. */
  private softPass(dt: number): void {
    const ctx = this.ctx;
    this.softN = 0;
    try {
      ctx.ragdolls?.portalPass?.(this.softVisit, this.passOut);
    } catch (err) {
      reportError('[portals] ragdolls', err);
    }
    try {
      ctx.features.animals?.portalPass?.(this.softVisit, this.passOut);
    } catch (err) {
      reportError('[portals] animals', err);
    }
    this.holeT -= dt;
    if (this.holeT > 0) return;
    this.holeT = 1 / Math.max(0.5, PT.holePeopleHz);
    for (const r of this.ringList) {
      if (!r.hole || r.open < 0.5 || r.openTo < 0.5) continue;
      const tw = twin(r);
      if (!tw || tw.open < 0.5 || tw.openTo < 0.5) continue;
      try {
        ctx.npcs.ragdollHit?.(r.pos.x, r.pos.y + 0.1, r.pos.z, r.r * 0.8, 0, -4, 0);
      } catch {
        /* npcs */
      }
    }
  }

  /**
   * One verlet body: did its pelvis go p0 → p1 through a disc (or is it lying / standing on a hole)? Then out.m = the
   * rigid carry (about p1, pushed clear so its whole last step sits on the exit side: no ping-pong without ids) and
   * out.dv = the extra exit speed.
   */
  private readonly softVisit = (x0: number, y0: number, z0: number, x1: number, y1: number, z1: number, out: { m: THREE.Matrix4; dv: THREE.Vector3 }): boolean => {
    if (this.softN >= 24) return false;
    const sx = x1 - x0, sy = y1 - y0, sz = z1 - z0;
    const seg = Math.sqrt(sx * sx + sy * sy + sz * sz);
    const vx = sx * 60, vy = sy * 60, vz = sz * 60;
    for (const r of this.ringList) {
      if (r.openTo < 0.5 || r.open < 0.5) continue;
      const dx = x1 - r.pos.x, dy = y1 - r.pos.y, dz = z1 - r.pos.z;
      const reach = r.r + 4 + seg * 2;
      if (dx * dx + dy * dy + dz * dz > reach * reach) continue;
      let k = this.test(r, x0, y0, z0, x1, y1, z1, vx, vy, vz);
      let adv = 0;
      if (k === 0 && this.test(r, x1, y1, z1, x1 + sx, y1 + sy, z1 + sz, vx, vy, vz) === 1) {
        k = 1;
        adv = 1 / 60;
      }
      if (k === 0) continue;
      const to = twin(r);
      if (!to) return false;
      _p.set(x1 + vx * adv, y1 + vy * adv, z1 + vz * adv);
      _pv.set(vx, vy, vz);
      _pw.set(0, 0, 0);
      _q.identity();
      const d1 = side(r, _p.x, _p.y, _p.z);
      let exitSign = d1 < 0 ? 1 : -1;
      if (k === 2) {
        _p.addScaledVector(r.n, -(d1 + 0.05));
        const vn = _pv.dot(r.n);
        if (vn > -PT.holeSpeed) _pv.addScaledVector(r.n, -PT.holeSpeed - vn);
        exitSign = 1;
      }
      const speedIn = _pv.length();
      this.mapState(r, to, exitSign, Math.max(1, (speedIn / 60 + 0.4) / 0.6), _p, _pv, _pw, _q);
      const loop = this.isLoop(r.pair);
      if (loop) {
        centre(to, _p, _pv);
        const sp = _pv.length();
        const want = Math.min(PT.loopCap, Math.max(sp, speedIn) * PT.loopGain);
        if (sp > 0.01) _pv.multiplyScalar(want / sp);
        r.pair.loopPasses = this.clock - r.pair.loopAt < 30 ? r.pair.loopPasses + 1 : 1;
        r.pair.loopAt = this.clock;
      }
      // out.m: x → _p + R (x − p1); out.dv = v' − R v
      out.m.makeRotationFromQuaternion(_q);
      const e = out.m.elements;
      e[12] = _p.x - (e[0] * x1 + e[4] * y1 + e[8] * z1);
      e[13] = _p.y - (e[1] * x1 + e[5] * y1 + e[9] * z1);
      e[14] = _p.z - (e[2] * x1 + e[6] * y1 + e[10] * z1);
      out.dv.set(_pv.x - (e[0] * vx + e[4] * vy + e[8] * vz), _pv.y - (e[1] * vx + e[5] * vy + e[9] * vz), _pv.z - (e[2] * vx + e[6] * vy + e[10] * vz));
      this.softN++;
      this.effects(r, to, _p, _pv.length(), 80, false, loop);
      return true;
    }
    return false;
  };

  /**
   * Did p0→p1 go through the disc of r? 0 = no, 1 = through the plane (sign change inside the radius), 2 = swallowed by
   * a hole (rolled onto it, not moving up).
   */
  private test(r: Ring, x0: number, y0: number, z0: number, x1: number, y1: number, z1: number, vx: number, vy: number, vz: number): number {
    if (r.openTo < 0.5 || r.open < 0.5 || r.tiltT >= 0) return 0;
    const tw = twin(r);
    if (!tw || tw.openTo < 0.5 || tw.open < 0.5) return 0;
    const d1 = side(r, x1, y1, z1);
    const d0 = side(r, x0, y0, z0);
    if ((d0 > 0 && d1 <= 0) || (d0 < 0 && d1 >= 0)) {
      const k = d0 / (d0 - d1);
      const ix = x0 + (x1 - x0) * k, iy = y0 + (y1 - y0) * k, iz = z0 + (z1 - z0) * k;
      if (radial(r, ix, iy, iz) <= r.r * r.open) return 1;
    }
    if (r.hole && d1 > -1 && d1 < 2.2 && r.n.x * vx + r.n.y * vy + r.n.z * vz < 1 && radial(r, x1, y1, z1) < r.r * 0.86) return 2;
    return 0;
  }

  /** Carry a body through: from → to. kind 2 = a hole swallowed it. */
  private crossBody(b: RAPIER_T.RigidBody, slot: number, from: Ring, to: Ring, kind: number, isPlayer: boolean, advance: number): void {
    const ctx = this.ctx;
    const t = b.translation(_t);
    const lv = b.linvel(_v);
    const av = b.angvel(_w);
    const rot = b.rotation(_r);
    _p.set(t.x, t.y, t.z);
    _pv.set(lv.x, lv.y, lv.z);
    _pw.set(av.x, av.y, av.z);
    _q.set(rot.x, rot.y, rot.z, rot.w);
    if (advance > 0) _p.addScaledVector(_pv, advance);
    const d1 = side(from, _p.x, _p.y, _p.z);
    let exitSign = d1 < 0 ? 1 : -1;
    if (kind === 2) {
      // a hole: drop it onto (just under) the disc and make sure it goes INTO it
      _p.addScaledVector(from.n, -(d1 + 0.05));
      const vn = _pv.dot(from.n);
      if (vn > -PT.holeSpeed) _pv.addScaledVector(from.n, -PT.holeSpeed - vn);
      exitSign = 1;
    }
    // T2-N10-b: a size-rayed body wider than this ring jams half-through
    const sz = ctx.features.size;
    const rad = sz ? sz.radiusOf(b.handle) : NaN;
    if (rad === rad && PT.jamK > 0 && rad * PT.jamK > from.r * Math.max(0.05, from.open)) {
      this.jam(b, slot, from, kind, rad, isPlayer);
      return;
    }
    let mass = b.mass();
    if (!(mass > 0)) mass = 1000;
    let ext = THREE.MathUtils.clamp(Math.cbrt(mass / 400), 0.5, 14);
    if (rad === rad) ext = Math.max(ext, Math.min(60, rad * 0.6));
    const speedIn = _pv.length();
    this.mapState(from, to, exitSign, ext, _p, _pv, _pw, _q);
    // the infinite drop: faster every pass
    const pair = from.pair;
    const loop = this.isLoop(pair);
    if (loop) {
      centre(to, _p, _pv);
      const sp = _pv.length();
      const want = Math.min(PT.loopCap, Math.max(sp, speedIn) * PT.loopGain);
      if (sp > 0.01) _pv.multiplyScalar(want / sp);
      pair.loopPasses = this.clock - pair.loopAt < 30 ? pair.loopPasses + 1 : 1;
      pair.loopAt = this.clock;
    }
    // far exit
    const me = this.me(_a);
    const far = _p.distanceTo(me) > PT.farDist;
    if (isPlayer && far && to.pos.y - this.groundAt(to.pos.x, to.pos.z) < PT.farSkyAgl) {
      this.warpPlayer(to, exitSign, ext, _pv, _pw, _q);
      this.cool[slot] = this.time + 2;
      this.sizeThrough(null, from, to, true);
      return;
    }
    const sky = this.skyPlaneOf(b);
    if (!isPlayer && far && !sky) {
      this.queue(b, to, _p, _pv, _pw, _q);
      this.untrack(slot);
      this.effects(from, to, _p, speedIn, mass, isPlayer, false);
      this.sizeThrough(b, from, to, false);
      return;
    }
    this.apply(b, _p, _pv, _pw, _q);
    if (sky) this.skyAfter(sky, b, _pv);
    this.px[slot] = _p.x;
    this.py[slot] = _p.y;
    this.pz[slot] = _p.z;
    this.cool[slot] = this.time + PT.cooldown;
    if (isPlayer) this.playerAfter(_pv.length());
    this.effects(from, to, _p, _pv.length(), mass, isPlayer, loop);
    if (!loop) this.sizeThrough(b, from, to, isPlayer);
  }

  private jamToastT = -99;

  /**
   * T2-N10-b: too big for the ring. Its centre goes back just on the side it came from (the rest of it stays through
   * the disc: the half-through draw shows it poking out of the twin), the speed into the disc bounces back off the rim
   * with sparks, a crunch and a D01 knock. A hole (kind 2) just holds it up.
   */
  private jam(b: RAPIER_T.RigidBody, slot: number, from: Ring, kind: number, rad: number, isPlayer: boolean): void {
    const ctx = this.ctx;
    this.cool[slot] = this.time + 0.5;
    if (kind === 2) return;
    const t = b.translation(_t);
    const lv = b.linvel(_v);
    _p.set(t.x, t.y, t.z);
    _pv.set(lv.x, lv.y, lv.z);
    const n = from.n;
    const d = side(from, _p.x, _p.y, _p.z);
    const vn = _pv.dot(n);
    const entry = vn > 0.01 ? -1 : vn < -0.01 ? 1 : d >= 0 ? 1 : -1;
    _p.addScaledVector(n, entry * Math.min(2, rad * 0.25) - d);
    _pv.addScaledVector(n, -vn * (1 + PT.jamBounce));
    const speed = Math.abs(vn);
    try {
      b.setTranslation(_p, true);
      b.setLinvel(_pv, true);
      const av = b.angvel(_w);
      _pw.set(av.x * 0.5 + (Math.random() - 0.5) * 0.6, av.y * 0.5, av.z * 0.5 + (Math.random() - 0.5) * 0.6);
      b.setAngvel(_pw, true);
    } catch (err) {
      reportError('[portals] jam', err);
      return;
    }
    this.px[slot] = _p.x;
    this.py[slot] = _p.y;
    this.pz[slot] = _p.z;
    from.flash = 1;
    // the rim point nearest the body: sparks + dust + a knock
    _a.copy(_p).addScaledVector(n, -side(from, _p.x, _p.y, _p.z)).sub(from.pos);
    if (_a.lengthSq() < 1e-4) _a.copy(from.ux);
    _a.normalize().multiplyScalar(from.r).add(from.pos);
    try {
      _c.copy(n).multiplyScalar(entry);
      ctx.fx.sparks(_a, _c, Math.min(1.6, 0.5 + speed * 0.04));
      ctx.fx.dust(_a, Math.min(2, 0.5 + rad * 0.03));
    } catch {
      /* fx */
    }
    if (speed > 3) {
      try {
        ctx.damage?.apply({ position: _a, radius: Math.max(3, Math.min(30, rad * 0.4)), impulse: Math.min(400, 20 + speed * 4), kind: 'impact', source: 'portals.jam', legacyEvent: false });
      } catch {
        /* damage */
      }
    }
    this.sound.shut(false);
    if (isPlayer) {
      try {
        ctx.cameraRig.shake(Math.min(1, 0.3 + speed * 0.02), 0.5);
      } catch {
        /* rig */
      }
    }
    if (this.clock - this.jamToastT > 3) {
      this.jamToastT = this.clock;
      this.toast(`🌀 jammed: ${Math.round(rad * 2)} m wide, the ring is ${Math.round(from.r * 2)} m (shrink it with 5 or widen the ring)`);
    }
  }

  /** T2-N10-b: rings of different sizes re-size what goes through (exit radius / entry radius) via the size ray. */
  private sizeThrough(b: RAPIER_T.RigidBody | null, from: Ring, to: Ring, isPlayer: boolean): void {
    if (!PT.sizeThrough) return;
    const sz = this.ctx.features.size;
    if (!sz) return;
    const ratio = to.r / Math.max(0.1, from.r);
    const min = Math.max(1.01, PT.sizeThroughMin);
    if (ratio < min && ratio > 1 / min) return;
    try {
      const r = isPlayer ? sz.me('mul', ratio, false) : b ? sz.sizeBody(b.handle, 'mul', ratio, 'none') : '';
      if (isPlayer && r && !r.startsWith('error')) this.toast(`🌀 ${r}`);
    } catch (err) {
      reportError('[portals] size through', err);
    }
  }

  /** p / v / w / q (world, LOCAL) through from → to, pushed clear of the exit disc on the exit side. */
  private mapState(from: Ring, to: Ring, exitSign: number, ext: number, p: THREE.Vector3, v: THREE.Vector3, w: THREE.Vector3, q: THREE.Quaternion): void {
    relRot(from, to, _rel);
    mapPoint(from, to, p, _rel);
    v.applyQuaternion(_rel);
    w.applyQuaternion(_rel);
    q.premultiply(_rel);
    // clear of the exit plane on the exit side, out at least minExit
    const clear = 0.3 + ext * 0.6;
    const s = side(to, p.x, p.y, p.z) * exitSign;
    if (s < clear) p.addScaledVector(to.n, (clear - s) * exitSign);
    const vn = v.dot(to.n) * exitSign;
    if (vn < PT.minExit) v.addScaledVector(to.n, (PT.minExit - vn) * exitSign);
  }

  private apply(b: RAPIER_T.RigidBody, p: THREE.Vector3, v: THREE.Vector3, w: THREE.Vector3, q: THREE.Quaternion): void {
    try {
      b.setTranslation(p, true);
      b.setRotation(q, true);
      b.setLinvel(v, true);
      b.setAngvel(w, true);
      this.snapped.add(b.handle);
    } catch (err) {
      reportError('[portals] crossing failed', err);
    }
  }

  // ─────────────────────────────── the player ───────────────────────────────
  /** Non-body playables (foot, hero, mounts…): their handoff point crosses. */
  private playerPoint(): void {
    const ctx = this.ctx;
    const act = ctx.control?.active;
    if (!act || this.warping) {
      this.pValid = false;
      return;
    }
    let h: Handoff;
    try {
      h = act.handoff(this.ho);
    } catch {
      this.pValid = false;
      return;
    }
    const p = h.position;
    if (!this.pValid || this.time < this.pCool) {
      this.pPrev.copy(p);
      this.pValid = true;
      return;
    }
    const x0 = this.pPrev.x, y0 = this.pPrev.y, z0 = this.pPrev.z;
    this.pPrev.copy(p);
    const v = h.velocity;
    for (const r of this.ringList) {
      let k = this.test(r, x0, y0, z0, p.x, p.y, p.z, v.x, v.y, v.z);
      // a step ahead (a hole on the ground / a ring on a wall would stop you first)
      if (k === 0 && this.test(r, p.x, p.y, p.z, p.x + v.x / 60, p.y + v.y / 60, p.z + v.z / 60, v.x, v.y, v.z) === 1) {
        p.addScaledVector(v, 1 / 60);
        k = 1;
      }
      if (k === 0) continue;
      const to = twin(r);
      if (!to) break;
      _p.copy(p);
      _pv.copy(v);
      _pw.set(0, 0, 0);
      _q.setFromAxisAngle(_a.set(0, 1, 0), h.yaw);
      const d1 = side(r, _p.x, _p.y, _p.z);
      let exitSign = d1 < 0 ? 1 : -1;
      if (k === 2) {
        _p.addScaledVector(r.n, -(d1 + 0.05));
        const vn = _pv.dot(r.n);
        if (vn > -PT.holeSpeed) _pv.addScaledVector(r.n, -PT.holeSpeed - vn);
        exitSign = 1;
      }
      const speedIn = _pv.length();
      this.mapState(r, to, exitSign, 1, _p, _pv, _pw, _q);
      const loop = this.isLoop(r.pair);
      if (loop) {
        centre(to, _p, _pv);
        const sp = _pv.length();
        const want = Math.min(PT.loopCap, Math.max(sp, speedIn) * PT.loopGain);
        if (sp > 0.01) _pv.multiplyScalar(want / sp);
        r.pair.loopPasses = this.clock - r.pair.loopAt < 30 ? r.pair.loopPasses + 1 : 1;
        r.pair.loopAt = this.clock;
      }
      if (_p.distanceTo(p) > PT.farDist && to.pos.y - this.groundAt(to.pos.x, to.pos.z) < PT.farSkyAgl) {
        this.warpPlayer(to, exitSign, 1, _pv, _pw, _q);
        this.pCool = this.time + 2;
        return;
      }
      _a.set(0, 0, 1).applyQuaternion(_q);
      const out = this.ho;
      out.position.copy(_p);
      out.velocity.copy(_pv);
      out.yaw = Math.atan2(_a.x, _a.z);
      out.pitch = 0;
      out.agl = Math.max(0, _p.y - this.groundAt(_p.x, _p.z));
      out.grounded = false;
      try {
        act.place(out);
      } catch (err) {
        reportError('[portals] place failed', err);
      }
      this.pPrev.copy(_p);
      this.pCool = this.time + PT.cooldown;
      this.playerAfter(_pv.length());
      this.effects(r, to, _p, _pv.length(), 80, true, loop);
      if (!loop) this.sizeThrough(null, r, to, true);
      return;
    }
  }

  /** After you came out: camera snapped to the new side, a kick, slow-mo on a fast exit, the director's take. */
  private playerAfter(speed: number): void {
    const ctx = this.ctx;
    try {
      ctx.cameraRig.snap();
      (ctx.cameraRig as unknown as { blastShake?: (t: number, d: number, k: number) => void }).blastShake?.(0.18, 0.3, 5);
    } catch {
      /* camera */
    }
    if (PT.exitSlowSpeed > 0 && speed > PT.exitSlowSpeed && !this.loopingPair()) {
      ctx.game.holdTimeScale('portals', PT.exitSlowScale);
      this.slowT = PT.exitSlowSeconds;
      try {
        const d = ctx.director;
        if (d?.on && d.take) d.take(null, null, 2.6);
      } catch {
        /* director */
      }
    }
  }

  /** A far exit near the ground: G02 warp with the ring's swirl as the cover, then the exact exit pose. */
  private warpPlayer(to: Ring, exitSign: number, ext: number, v: THREE.Vector3, w: THREE.Vector3, q: THREE.Quaternion): void {
    const ctx = this.ctx;
    const tp = ctx.features.teleport;
    // keep the exit state relative to the ring (it may move / the origin re-centres meanwhile)
    _q2.copy(to.quat).invert();
    const lv = v.clone().applyQuaternion(_q2);
    const lw = w.clone().applyQuaternion(_q2);
    const lq = q.clone().premultiply(_q2);
    const id = to.id;
    const head = yawToHeading(Math.atan2(v.x, v.z));
    const speed = v.length();
    if (!tp) {
      // TODO(T2-N07): no G02: a plain place at the exit
      return;
    }
    this.warping = true;
    const finish = () => {
      this.warping = false;
      const r = this.allRings(this.ringList).find((x) => x.id === id);
      if (!r) return;
      _pv.copy(lv).applyQuaternion(r.quat);
      _pw.copy(lw).applyQuaternion(r.quat);
      _q.copy(lq).premultiply(r.quat);
      _p.copy(r.pos).addScaledVector(r.n, (0.3 + ext * 0.6) * exitSign);
      const m = ctx.game.mode;
      const b = m === 'car' || m === 'plane' ? playerBody(ctx) : null;
      if (b) this.apply(b, _p, _pv, _pw, _q);
      else {
        const act = ctx.control?.active;
        if (act) {
          _a.set(0, 0, 1).applyQuaternion(_q);
          this.ho.position.copy(_p);
          this.ho.velocity.copy(_pv);
          this.ho.yaw = Math.atan2(_a.x, _a.z);
          this.ho.pitch = 0;
          this.ho.agl = Math.max(0, _p.y - this.groundAt(_p.x, _p.z));
          this.ho.grounded = false;
          act.place(this.ho);
        }
      }
      r.flash = 1;
      this.pValid = false;
      try {
        ctx.cameraRig.snap();
      } catch {
        /* camera */
      }
    };
    try {
      tp.teleportTo(
        { ax: to.ax, az: to.az, name: 'Portal' },
        {
          exact: true,
          heading: head,
          speed,
          quiet: true,
          coverTitle: 'Wormhole',
          coverIcon: '🌀',
          coverText: `ring ${to.which.toUpperCase()} · ${Math.round(speed * 3.6)} km/h`,
          beforeReveal: finish,
        },
      ).then(
        () => {
          this.warping = false;
        },
        () => {
          this.warping = false;
        },
      );
    } catch (err) {
      this.warping = false;
      reportError('[portals] warp failed', err);
    }
  }

  // ─────────────────────────────── carriers ───────────────────────────────
  private skyPlaneOf(b: RAPIER_T.RigidBody): { id: number; yaw: number; alt: number; interp: BodyInterpolator; hit: boolean; tracked: TrackedPlane } | null {
    const tr = missileSystem(this.ctx)?.traffic;
    if (!tr) return null;
    for (const p of tr.planes) {
      if (p.gone) continue;
      const pb = tr.body(p);
      if (pb && pb.handle === b.handle) return p as unknown as { id: number; yaw: number; alt: number; interp: BodyInterpolator; hit: boolean; tracked: TrackedPlane };
    }
    return null;
  }

  /** A sky plane came out: its autopilot flies on from here (yaw / altitude), or it falls if it came out nose-down. */
  private skyAfter(sp: { id: number; yaw: number; alt: number; interp: BodyInterpolator; hit: boolean }, b: RAPIER_T.RigidBody, v: THREE.Vector3): void {
    const st = this.ctx.skyTraffic as unknown as { relocate?: (id: number, p: THREE.Vector3, q: THREE.Quaternion, v: THREE.Vector3) => void; markHit?: (p: unknown) => void } | undefined;
    try {
      if (st?.relocate) {
        const t = b.translation(_t);
        const r = b.rotation(_r);
        st.relocate(sp.id, _a.set(t.x, t.y, t.z), _q2.set(r.x, r.y, r.z, r.w), v);
        return;
      }
      // TODO(T2-N07): no skyTraffic.relocate yet: steer the record ourselves
      sp.yaw = Math.atan2(v.x, v.z);
      sp.alt = b.translation(_t).y;
      sp.interp.reset(b);
      const sp2 = v.length();
      if (sp2 > 1 && v.y / sp2 < -0.5 && !sp.hit) st?.markHit?.(sp);
    } catch (err) {
      reportError('[portals] sky plane', err);
    }
  }

  // ─────────────────────────────── in transit ───────────────────────────────
  private queue(b: RAPIER_T.RigidBody, to: Ring, p: THREE.Vector3, v: THREE.Vector3, w: THREE.Vector3, q: THREE.Quaternion): void {
    const cap = Math.max(1, Math.min(TRANSIT, PT.transitCap | 0));
    while (this.transit.length >= cap) {
      const old = this.transit.shift()!;
      this.release(old, null);
    }
    try {
      b.setTranslation(p, false);
      b.setRotation(q, false);
      b.setLinvel(_v0, false);
      b.setAngvel(_v0, false);
      b.setEnabled(false);
      this.snapped.add(b.handle);
    } catch (err) {
      reportError('[portals] transit park failed', err);
      return;
    }
    this.transit.push({ h: b.handle, ring: to.id, vx: v.x, vy: v.y, vz: v.z, wx: w.x, wy: w.y, wz: w.z, t: this.clock });
  }

  private transitStep(): void {
    const me = this.me(_b);
    const rings = this.ringList;
    for (let k = this.transit.length - 1; k >= 0; k--) {
      const e = this.transit[k];
      const r = rings.find((x) => x.id === e.ring) ?? null;
      if (r && r.pos.distanceTo(me) > PT.transitNear) continue;
      this.transit.splice(k, 1);
      this.release(e, r);
    }
  }

  private release(e: Transit, r: Ring | null): void {
    const b = this.ctx.physics.world.getRigidBody(e.h);
    if (!b) return;
    try {
      b.setEnabled(true);
      _v.x = e.vx;
      _v.y = e.vy;
      _v.z = e.vz;
      b.setLinvel(_v, true);
      _w.x = e.wx;
      _w.y = e.wy;
      _w.z = e.wz;
      b.setAngvel(_w, true);
      if (r) r.flash = 1;
    } catch (err) {
      reportError('[portals] transit release failed', err);
    }
  }

  private releaseTransit(): void {
    while (this.transit.length) this.release(this.transit.pop()!, null);
  }

  // ─────────────────────────────── crossing fx ───────────────────────────────
  private effects(from: Ring, to: Ring, at: THREE.Vector3, speed: number, mass: number, isPlayer: boolean, loop: boolean): void {
    const ctx = this.ctx;
    from.flash = 1;
    to.flash = 1;
    from.pair.crossings++;
    this.crossings++;
    const cam = ctx.engine.camera.getWorldPosition(_c);
    const near = Math.min(cam.distanceTo(from.pos), cam.distanceTo(to.pos)) < 400;
    this.sound.vwomp(speed, near || isPlayer);
    // dust ring when the exit is near the ground
    const g = this.groundAt(to.pos.x, to.pos.z);
    if (to.pos.y - to.r - g < 6 && cam.distanceTo(to.pos) < 800) {
      try {
        _d.set(to.pos.x, g + 0.5, to.pos.z);
        ctx.fx.dust(_d, Math.min(1, 0.3 + speed / 80));
      } catch {
        /* fx */
      }
    }
    if (isPlayer) ctx.events.emit('vibrate', { pattern: [25] });
    if (speed > PT.bigSpeed || mass > PT.bigMass) {
      const kind = isPlayer ? 'player' : mass > 20000 ? 'heavy' : 'body';
      ctx.events.emit('portals.crossed', { from: from.id, to: to.id, speed, mass, kind, position: at.clone() });
      if (!isPlayer && !loop) {
        const score = Math.min(2, 0.4 + (speed / 120) * Math.log10(Math.max(10, mass)) * 0.35);
        ctx.events.emit('bigMoment', { position: at.clone(), score, kind: 'portals.crossed', radius: Math.max(30, to.r * 1.5) });
      }
    }
  }

  // ─────────────────────────────── the guillotine ───────────────────────────────
  /** A ring snapping shut cuts whatever straddles its disc: planes split at the joints in the cut, cars wreck, towers shear. */
  private guillotine(r: Ring): number {
    if (r.open < 0.3) return 0;
    const ctx = this.ctx;
    const to = twin(r);
    let n = 0;
    const handled = new Set<number>();
    // ── planes (yours + the sky's): break the joints lying in the cut ──
    const planes: { tp: TrackedPlane; sky: unknown }[] = [];
    if (ctx.game.mode === 'plane' && ctx.planes.currentTracked) planes.push({ tp: ctx.planes.currentTracked, sky: null });
    const tr = missileSystem(ctx)?.traffic;
    if (tr) for (const p of tr.planes) if (!p.gone && p.tracked) planes.push({ tp: p.tracked, sky: p });
    for (const { tp } of planes) {
      const b = tp.body;
      if (!b || !b.isValid()) continue;
      const t = b.translation(_t);
      if (Math.abs(side(r, t.x, t.y, t.z)) > 90 || radial(r, t.x, t.y, t.z) > r.r + 60) continue;
      const rot = b.rotation(_r);
      _q.set(rot.x, rot.y, rot.z, rot.w);
      const ids: string[] = [];
      let best = '';
      let bd = Infinity;
      for (const j of tp.visual.joints) {
        if (tp.brokenJoints.has(j.id)) continue;
        _a.copy(j.position).applyQuaternion(_q);
        _a.x += t.x;
        _a.y += t.y;
        _a.z += t.z;
        const d = Math.abs(side(r, _a.x, _a.y, _a.z));
        if (radial(r, _a.x, _a.y, _a.z) > r.r) continue;
        if (d < PT.cutBand) ids.push(j.id);
        if (d < bd) {
          bd = d;
          best = j.id;
        }
      }
      if (!ids.length && best && bd < PT.cutBand * 2.5) ids.push(best);
      if (!ids.length) continue;
      handled.add(b.handle);
      const vel = b.linvel(_v);
      const through = r.n.x * vel.x + r.n.y * vel.y + r.n.z * vel.z < 0 ? -1 : 1;
      _b.set(t.x, t.y, t.z);
      _b.addScaledVector(r.n, -side(r, t.x, t.y, t.z));
      try {
        const pieces = ctx.breakup.breakJoints(tp, ids, { center: _b.clone(), energy: 0.35, kind: 'impact' });
        n++;
        // the half that was already through comes out of the twin
        if (to && to.open > 0.3) {
          const bodies: RAPIER_T.RigidBody[] = [];
          for (const pc of pieces) bodies.push(pc.body);
          if (tp.body && tp.body.isValid()) bodies.push(tp.body);
          for (const pb of bodies) {
            const pt = pb.translation(_t);
            if (side(r, pt.x, pt.y, pt.z) * through <= 0) continue;
            this.throughNow(pb, r, to, -through);
          }
        }
      } catch (err) {
        reportError('[portals] plane cut', err);
        ctx.damage?.apply({ position: _b, radius: 6, impulse: 60, kind: 'explosion', source: 'portals.cut', legacyEvent: true });
        n++;
      }
      this.sparksAt(_b, r, 6);
    }
    // ── bodies straddling the disc: cars wreck, the rest gets flung ──
    const world = ctx.physics.world;
    const me = ctx.game.mode === 'car' ? ctx.vehicle.chassis : null;
    for (let i = 0; i < this.hi; i++) {
      const h = this.hnd[i];
      if (!(h === h) || handled.has(h)) continue;
      const b = world.getRigidBody(h);
      if (!b) continue;
      const t = b.translation(_t);
      let mass = b.mass();
      if (!(mass > 0)) mass = 500;
      const ext = THREE.MathUtils.clamp(Math.cbrt(mass / 400), 0.4, 14);
      const d = side(r, t.x, t.y, t.z);
      if (Math.abs(d) > Math.max(PT.carBand, ext * 0.8) || radial(r, t.x, t.y, t.z) > r.r) continue;
      _b.set(t.x, t.y, t.z).addScaledVector(r.n, -d);
      if (mass > 600) {
        ctx.damage?.apply({ position: _b, radius: 3, impulse: 400, kind: 'impact', source: 'portals.cut', velocity: _c.copy(r.n).multiplyScalar(d > 0 ? 8 : -8), legacyEvent: false });
        if (me && me.handle === h && !ctx.vehicle.state.exploded) {
          try {
            ctx.vehicle.explode();
          } catch {
            /* vehicle */
          }
        }
      }
      // fling: a spin and a shove out of the plane
      _v.x = r.n.x * Math.sign(d || 1) * 6 + (Math.random() - 0.5) * 4;
      _v.y = 4 + Math.random() * 3;
      _v.z = r.n.z * Math.sign(d || 1) * 6 + (Math.random() - 0.5) * 4;
      try {
        b.applyImpulse({ x: _v.x * mass, y: _v.y * mass, z: _v.z * mass }, true);
        b.applyTorqueImpulse({ x: (Math.random() - 0.5) * mass * 6, y: (Math.random() - 0.5) * mass * 6, z: (Math.random() - 0.5) * mass * 6 }, true);
      } catch {
        /* body */
      }
      this.sparksAt(_b, r, 3);
      n++;
    }
    // ── T2-N07-b: ragdolls and animals in the disc are slapped out of it ──
    try {
      const k = Math.max(1, r.r * 0.6);
      const people = ctx.ragdolls?.throwAt(r.pos, r.r, r.n.x * 9, 6 + Math.abs(r.n.y) * 6, r.n.z * 9) ?? 0;
      const beasts = ctx.features.animals?.launchAt?.(r.pos, k, 12) ?? 0;
      if (people + beasts > 0) n++;
    } catch {
      /* soft bodies */
    }
    // ── towers across the disc ──
    n += this.slice(r);
    if (n > 0) {
      this.ringSparks(r);
      try {
        ctx.features.slowmo?.hitStop(0.15);
      } catch {
        /* slowmo */
      }
      ctx.events.emit('vibrate', { pattern: [50, 30, 90] });
      ctx.events.emit('bigMoment', { position: r.pos.clone(), score: 1.6, kind: 'portals.cut', radius: Math.max(40, r.r * 2) });
      try {
        const cam = ctx.engine.camera.getWorldPosition(_c);
        if (cam.distanceTo(r.pos) < 2500) ctx.director?.cut?.(r.pos.clone(), { radius: Math.max(30, r.r * 1.6), seconds: 3 });
      } catch {
        /* director */
      }
    }
    return n;
  }

  /** Move a piece through the pair now (guillotine halves). */
  private throughNow(b: RAPIER_T.RigidBody, from: Ring, to: Ring, exitSign: number): void {
    const t = b.translation(_t);
    const lv = b.linvel(_v);
    const av = b.angvel(_w);
    const rot = b.rotation(_r);
    _p.set(t.x, t.y, t.z);
    _pv.set(lv.x, lv.y, lv.z);
    _pw.set(av.x, av.y, av.z);
    _q.set(rot.x, rot.y, rot.z, rot.w);
    let mass = b.mass();
    if (!(mass > 0)) mass = 2000;
    this.mapState(from, to, exitSign, THREE.MathUtils.clamp(Math.cbrt(mass / 400), 0.5, 14), _p, _pv, _pw, _q);
    this.apply(b, _p, _pv, _pw, _q);
    this.sparksAt(_p, to, 6);
    const i = this.slotOf.get(b.handle);
    if (i !== undefined) this.cool[i] = this.time + 0.5;
  }

  /** Shear what stands in the disc: D03 owners topple above the cut's segment, city lots collapse, else a D01 cut. */
  private slice(r: Ring): number {
    const ctx = this.ctx;
    const D = ctx.damage;
    if (!D) return 0;
    let n = 0;
    let cnt = 0;
    try {
      cnt = D.query(r.pos, r.r * 0.9, _hits, SOLID);
    } catch {
      return 0;
    }
    const cutY = r.pos.y;
    const dir = _d.set(r.n.x, 0, r.n.z);
    if (dir.lengthSq() < 0.01) this.ctx.engine.camera.getWorldDirection(dir).setY(0);
    if (dir.lengthSq() < 1e-6) dir.set(0, 0, 1);
    dir.normalize();
    for (let k = 0; k < cnt && n < 2; k++) {
      const h = _hits[k];
      const c = h.spec.center;
      const g = this.groundAt(c.x, c.z);
      if (cutY < g + 3) continue; // a cut at the foot is a ground cut
      const own = h.spec.owner as {
        topple?: (d: THREE.Vector3, o?: { segment?: number }) => void;
        count?: number;
        segment?: (i: number, out: { center: THREE.Vector3; half: THREE.Vector3; quat: THREE.Quaternion }) => boolean;
      } | undefined;
      let done = false;
      if (own && typeof own.topple === 'function') {
        let seg = 0;
        const count = typeof own.count === 'number' ? own.count : 0;
        if (typeof own.segment === 'function') {
          for (let i = 0; i < count; i++) {
            if (!own.segment(i, _seg)) continue;
            if (_seg.center.y - _seg.half.y <= cutY) seg = i;
          }
        }
        try {
          own.topple(dir.clone(), { segment: seg });
          done = true;
        } catch (err) {
          reportError('[portals] slice', err);
        }
      }
      if (!done && h.spec.kind === 'building') {
        const cd = ctx.cityDamage as unknown as { lots?: () => { id: number; set: { name: string }; ax: number; az: number; w: number; d: number; ruined: boolean; handle: unknown }[] } | undefined;
        const lots = typeof cd?.lots === 'function' ? cd.lots() : null;
        if (lots && ctx.commands.has('collapse')) {
          const o = ctx.origin.offset;
          for (const l of lots) {
            if (l.ruined) continue;
            if (l.handle !== h && len2(l.ax - (c.x + o.x), l.az - (c.z + o.z)) > Math.max(l.w, l.d) * 0.75 + 6) continue;
            const deg = Math.round(((Math.atan2(dir.x, -dir.z) * 180) / Math.PI + 360) % 360);
            const res = ctx.commands.exec(`collapse topple ${l.id} set ${l.set.name} dir ${deg}`);
            if (!res.startsWith('error')) done = true;
            break;
          }
        }
      }
      if (!done) {
        // D01: the cut itself (a thin blade of damage across the disc)
        _b.set(c.x, cutY, c.z);
        const hp = Number.isFinite(h.hp) ? h.hp : 1e5;
        D.apply({ position: _b, radius: Math.max(6, r.r * 0.6), impulse: 40, kind: 'explosion', damage: hp + 1e4, target: h, dir, source: 'portals.cut', legacyEvent: true });
      }
      _b.set(c.x, cutY, c.z);
      this.sparksAt(_b, r, 10);
      n++;
    }
    if (n) ctx.events.emit('toast', { text: '✂ The ring shears the tower clean through', ms: 2200 });
    return n;
  }

  private sparksAt(p: THREE.Vector3, r: Ring, count: number): void {
    const fx = this.ctx.fx;
    for (let i = 0; i < count; i++) {
      _c.set(p.x + (Math.random() - 0.5) * 3, p.y + (Math.random() - 0.5) * 3, p.z + (Math.random() - 0.5) * 3);
      try {
        fx.sparks(_c, r.n, 1);
      } catch {
        return;
      }
    }
  }

  /** Sparks all around the rim as it slams. */
  private ringSparks(r: Ring): void {
    const fx = this.ctx.fx;
    const k = Math.min(18, 8 + Math.round(r.r / 6));
    for (let i = 0; i < k; i++) {
      const a = (i / k) * Math.PI * 2;
      _c.copy(r.pos).addScaledVector(r.ux, Math.cos(a) * r.r).addScaledVector(r.uy, Math.sin(a) * r.r);
      try {
        fx.sparks(_c, r.n, 0.8);
      } catch {
        return;
      }
    }
    try {
      fx.flash?.(r.pos.x, r.pos.y, r.pos.z, 4000, 6, Math.max(40, r.r * 3));
    } catch {
      /* fx */
    }
  }

  // ─────────────────────────────── meteors ───────────────────────────────
  private meteors(dt: number): void {
    const m = this.ctx.features.meteors;
    if (!m || !this.pairs.length || m.flyingCount <= 0) {
      if (this.met.size) this.met.clear();
      return;
    }
    this.metT -= dt;
    if (this.metT > 0) return;
    this.metT = 0.1;
    let st;
    try {
      st = m.status();
    } catch {
      return;
    }
    const seen = this.time;
    for (const f of st.flying) {
      const p = m.positionOf(f.id);
      if (!p) continue;
      const prev = this.met.get(f.id);
      if (!prev) {
        this.met.set(f.id, { x: p.x, y: p.y, z: p.z, t: seen });
        continue;
      }
      const vx = (p.x - prev.x) / Math.max(0.02, seen - prev.t), vy = (p.y - prev.y) / Math.max(0.02, seen - prev.t), vz = (p.z - prev.z) / Math.max(0.02, seen - prev.t);
      let crossed = false;
      for (const r of this.ringList) {
        _mp.copy(p);
        if (this.test(r, prev.x, prev.y, prev.z, p.x, p.y, p.z, vx, vy, vz) !== 1) {
          // T2-N07-b: polled at 10 Hz, so look a poll ahead: a rock about to hit a hole on the ground goes in now
          const la = 0.12;
          if (this.test(r, p.x, p.y, p.z, p.x + vx * la, p.y + vy * la, p.z + vz * la, vx, vy, vz) !== 1) continue;
          const d0 = side(r, p.x, p.y, p.z), d1 = side(r, p.x + vx * la, p.y + vy * la, p.z + vz * la);
          const k = (la * d0) / (d0 - d1) + 0.01;
          _mp.set(p.x + vx * k, p.y + vy * k, p.z + vz * k);
        }
        const to = twin(r);
        if (!to) break;
        this.meteorThrough(f.id, f.size, r, to, _mp, vx, vy, vz);
        crossed = true;
        break;
      }
      if (crossed) this.met.delete(f.id);
      else {
        prev.x = p.x;
        prev.y = p.y;
        prev.z = p.z;
        prev.t = seen;
      }
    }
    // forget landed ones
    if (this.met.size > st.flying.length + 8) {
      for (const id of this.met.keys()) if (!st.flying.some((f) => f.id === id)) this.met.delete(id);
    }
  }

  private meteorThrough(id: number, size: string, from: Ring, to: Ring, p: THREE.Vector3, vx: number, vy: number, vz: number): void {
    const m = this.ctx.features.meteors as unknown as {
      redirect?: (id: number, pos: THREE.Vector3, vel: THREE.Vector3) => boolean;
      cancel(id: number): void;
      drop(o: { target: THREE.Vector3; size?: string; from?: number; angle?: number; eta?: number; air?: boolean; breakup?: boolean; source?: string }): number;
    };
    _p.copy(p);
    _pv.set(vx, vy, vz);
    _pw.set(0, 0, 0);
    _q.identity();
    const d1 = side(from, p.x, p.y, p.z);
    this.mapState(from, to, d1 < 0 ? 1 : -1, 4, _p, _pv, _pw, _q);
    this.effects(from, to, _p, _pv.length(), 1e6, false, false);
    try {
      if (m.redirect && m.redirect(id, _p.clone(), _pv.clone())) return;
      // fallback (meteors without the T2-N07-b redirect hook): cancel at A, launch an identical rock from B
      m.cancel(id);
      const sp = Math.max(30, _pv.length());
      const dir = _a.copy(_pv).normalize();
      let target: THREE.Vector3;
      let air = false;
      let eta: number;
      if (dir.y < -0.05) {
        // march to the ground along the exit ray
        let lo = 0, hi = 8000;
        for (let i = 0; i < 18; i++) {
          const mm = (lo + hi) / 2;
          const x = _p.x + dir.x * mm, y = _p.y + dir.y * mm, z = _p.z + dir.z * mm;
          if (y < this.groundAt(x, z)) hi = mm;
          else lo = mm;
        }
        target = _p.clone().addScaledVector(dir, hi);
        eta = THREE.MathUtils.clamp(hi / sp, 0.5, 12);
      } else {
        target = _p.clone().addScaledVector(_pv, 3);
        air = true;
        eta = 3;
      }
      const from = ((Math.atan2(-dir.x, dir.z) * 180) / Math.PI + 360) % 360;
      const angle = THREE.MathUtils.clamp((Math.asin(THREE.MathUtils.clamp(-dir.y, -1, 1)) * 180) / Math.PI, 2, 89);
      m.drop({ target, size, from: (from + 180) % 360, angle, eta, air, breakup: false, source: 'portals' });
    } catch (err) {
      reportError('[portals] meteor', err);
    }
  }

  // ─────────────────────────────── origin ───────────────────────────────
  private shift(dx: number, dz: number): void {
    for (const p of this.pairs) {
      for (const r of [p.a, p.b]) {
        if (!r) continue;
        r.pos.x -= dx;
        r.pos.z -= dz;
      }
    }
    for (let i = 0; i < this.hi; i++) {
      this.px[i] -= dx;
      this.pz[i] -= dz;
    }
    this.pPrev.x -= dx;
    this.pPrev.z -= dz;
    for (const m of this.met.values()) {
      m.x -= dx;
      m.z -= dz;
    }
    this.view.shift(dx, dz);
  }

  // ─────────────────────────────── save ───────────────────────────────
  private dirty(): void {
    this.saveT = 1;
  }

  private persist(): void {
    const data: number[][][] = [];
    for (const p of this.pairs) {
      const row: number[][] = [];
      for (const r of [p.a, p.b]) {
        if (!r) {
          row.push([]);
          continue;
        }
        const q = r.tiltT >= 0 ? r.tiltTo : r.quat;
        row.push([Math.round(r.ax * 10) / 10, Math.round(r.pos.y * 10) / 10, Math.round(r.az * 10) / 10, q.x, q.y, q.z, q.w, r.r, r.openTo > 0.5 ? 1 : 0].map((x) => Math.round(x * 1e4) / 1e4));
      }
      data.push(row);
    }
    this.store.update((d) => {
      d.pairs = data;
    });
  }

  private restore(): void {
    const saved = this.store.data.pairs;
    if (!Array.isArray(saved) || !saved.length) return;
    const o = this.ctx.origin.offset;
    for (const row of saved.slice(-3)) {
      if (!Array.isArray(row)) continue;
      this.newPair(true);
      const ws: Which[] = ['a', 'b'];
      for (let k = 0; k < 2; k++) {
        const v = row[k];
        if (!Array.isArray(v) || v.length < 8 || !v.every((x) => Number.isFinite(x))) continue;
        _a.set(v[0] - o.x, v[1], v[2] - o.z);
        _q.set(v[3], v[4], v[5], v[6]).normalize();
        this.place(ws[k], _a.clone(), { quat: _q.clone(), r: v[7], quiet: true });
        const p = this.current();
        const r = p ? (ws[k] === 'a' ? p.a : p.b) : null;
        if (r && v[8] === 0) r.openTo = 0;
      }
    }
    this.saveT = -1;
  }

  /** Bookmark lines that rebuild every pair (ABSOLUTE). */
  bookmarkLines(): string {
    if (!this.pairs.length) return '';
    const lines: string[] = ['portal clear'];
    let first = true;
    for (const p of this.pairs) {
      if (!first) lines.push('portal new');
      first = false;
      for (const r of [p.a, p.b]) {
        if (!r) continue;
        const ny = r.n.y;
        const how = ny > 0.9 ? 'flat' : ny < -0.9 ? 'down' : `face ${Math.round(yawToHeading(Math.atan2(r.n.x, r.n.z)))}`;
        const g = this.groundAt(r.pos.x, r.pos.z);
        lines.push(`portal ${r.which} at ${Math.round(r.ax)} ${Math.round(r.az)} alt ${Math.round((r.pos.y - g) * 10) / 10} size ${Math.round(r.r)} ${how}`);
        if (r.openTo < 0.5) lines.push(`portal shut ${r.which}`);
      }
    }
    return lines.join('\n');
  }

  // ─────────────────────────────── input ───────────────────────────────
  private wheel(e: WheelEvent): void {
    if (!this.ctx.input.isKeyDown('Digit7')) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    this.setSize(this.size * (e.deltaY < 0 ? PT.wheelStep : 1 / PT.wheelStep));
    this.keyUsed = true;
  }

  private holdShut(): string {
    // the nearest open ring shuts; none open = the nearest shut one reopens
    const open = this.pick('nearest');
    if (open) return this.shut(open.id);
    const shut = this.pick('nearest', true);
    return shut ? this.open(shut.id) : 'error: no ring';
  }

  private input(realDt: number): void {
    const inp = this.ctx.input;
    if (inp.pressed(PLACE_ACTION)) {
      this.keyDown = true;
      this.keyT = 0;
      this.keyUsed = false;
      this.keyFlat = inp.isKeyDown('ShiftLeft') || inp.isKeyDown('ShiftRight');
    }
    if (this.keyDown) {
      if (inp.held(PLACE_ACTION)) {
        this.keyT += realDt;
        if (!this.keyUsed && this.keyT >= PT.shutHold && this.pairs.length) {
          this.keyUsed = true;
          this.toast(this.holdShut());
        }
      } else {
        this.keyDown = false;
        if (!this.keyUsed) this.toast(this.placeAhead(this.keyFlat ? 'flat' : 'upright'));
      }
    }
    const g = this.ctx.features.god;
    const mine = !!g && g.power === 'portals';
    const held = mine && inp.held(POWER_ACTION);
    if (held) {
      if (!this.padDown) {
        this.padDown = true;
        this.padT = 0;
        this.padUsed = false;
      }
      this.padT += realDt;
      if (!this.padUsed && this.padT >= PT.shutHold && this.pairs.length) {
        this.padUsed = true;
        this.toast(this.holdShut());
      }
    } else if (this.padDown) {
      this.padDown = false;
      if (!this.padUsed) this.toast(this.placeAhead('upright'));
    }
  }

  // ─────────────────────────────── frame ───────────────────────────────
  update(dt: number): void {
    const ctx = this.ctx;
    const realDt = ctx.engine.realDt;
    this.clock += realDt;
    this.input(realDt);
    if (this.slowT >= 0) {
      this.slowT -= realDt;
      if (this.slowT < 0) ctx.game.holdTimeScale('portals', null);
    }
    this.meteors(dt);
    if (this.saveT >= 0) {
      this.saveT -= realDt;
      if (this.saveT < 0) this.persist();
    }
    this.render(realDt);
    this.chipUpdate(realDt);
  }

  private render(realDt: number): void {
    const mesh = this.mesh;
    const rings = this.allRings(this.ringList);
    let loopSpeed = 0;
    let loopPasses = 0;
    for (const p of this.pairs) {
      const loop = this.isLoop(p);
      if (p.loopPasses > 0 && (!loop || this.clock - p.loopAt > 6)) p.loopPasses = 0;
      if (loop && p.loopPasses > 0) {
        loopPasses = Math.max(loopPasses, p.loopPasses);
        loopSpeed = Math.max(loopSpeed, this.loopSpeed());
      }
    }
    // the view through the nearest on-screen ring (high quality only)
    const live = this.view.pick(rings);
    for (const r of rings) {
      // open / shut, grow in, tilt
      const sp = r.openTo > r.open ? realDt / 0.35 : realDt / Math.max(0.02, PT.shutTime);
      r.open = r.openTo > r.open ? Math.min(r.openTo, r.open + sp) : Math.max(r.openTo, r.open - sp);
      r.flash = Math.max(0, r.flash - realDt * 3);
      if (r.tiltT >= 0) {
        r.tiltT += realDt;
        const k = Math.min(1, r.tiltT / Math.max(0.05, PT.tiltTime));
        const e = k * k * (3 - 2 * k);
        r.quat.slerpQuaternions(r.tiltFrom, r.tiltTo, e);
        refresh(r, this.ctx.origin.offset);
        if (k >= 1) {
          r.tiltT = -1;
          r.hole = false;
          this.dirty();
        }
      }
      const tw = twin(r);
      const grow = Math.min(1, (this.clock - r.born) / 0.4);
      const gr = r.r * (0.3 + 0.7 * (1 - (1 - grow) * (1 - grow)));
      const colors = COLORS[(r.pair.id - 1) % COLORS.length];
      const col = colors[r.which === 'a' ? 0 : 1];
      const twCol = colors[r.which === 'a' ? 1 : 0];
      const openK = tw ? r.open : 0;
      mesh.ring(r.slot, r.pos, r.quat, gr, col, openK, r.flash, r.id * 0.37, r.openTo < 0.5 ? 2 : 0);
      mesh.discAt(r.slot, r.pos, r.quat, gr, col, tw ? twCol : 0x404050, tw ? r.open : 0.25 * r.open, r.flash, r.id * 0.37, live === r);
    }
    // the aim ghost while 7 / POWER is held
    if ((this.keyDown && !this.keyUsed) || (this.padDown && !this.padUsed)) {
      this.aimPose(this.keyDown && this.keyFlat, this.size, _p, _q2);
      const p = this.current();
      const w: Which = !p || !p.a ? 'a' : !p.b ? 'b' : p.nextMove;
      const colors = COLORS[((p?.id ?? 1) - 1) % COLORS.length];
      mesh.ring(GHOST_SLOT, _p, _q2, this.size, colors[w === 'a' ? 0 : 1], 0, 0, 0.5, 1);
    } else mesh.hideRing(GHOST_SLOT);
    // the infinite drop: speed lines, lens, wind
    const playerLoop = loopPasses > 0 && this.playerNearLoop();
    const targetK = playerLoop ? Math.min(1, loopSpeed / PT.loopCap + 0.2) : 0;
    this.loopK += (targetK - this.loopK) * Math.min(1, realDt * 4);
    const fovT = playerLoop ? Math.min(PT.loopFovCap, loopPasses * PT.loopFov) : 0;
    this.fov += (fovT - this.fov) * Math.min(1, realDt * 3);
    const rig = this.ctx.cameraRig as unknown as { extraFov?: number };
    if (typeof rig.extraFov === 'number') rig.extraFov = Math.abs(this.fov) < 0.01 ? 0 : this.fov;
    if (playerLoop) this.sound.drop(loopSpeed);
    else this.sound.drop(-1);
    mesh.commit(rings.length > 0 || (this.keyDown && !this.keyUsed) || (this.padDown && !this.padUsed), realDt, this.loopK);
  }

  private loopSpeed(): number {
    const b = playerBody(this.ctx);
    if (b) {
      const v = b.linvel(_v);
      return Math.sqrt(v.x * v.x + v.y * v.y + v.z * v.z);
    }
    return this.ho.velocity.length();
  }

  private playerNearLoop(): boolean {
    const me = this.me(_b);
    for (const p of this.pairs) {
      if (!p.a || !p.b || p.loopPasses <= 0) continue;
      const lo = p.a.n.y > 0 ? p.a : p.b;
      const up = lo === p.a ? p.b : p.a;
      if (me.y > lo.pos.y - 20 && me.y < up.pos.y + 20 && len2(me.x - lo.pos.x, me.z - lo.pos.z) < lo.r * 1.5) return true;
    }
    return false;
  }

  /** The live view renders before the main frame (every state: menus show it too). */
  uiUpdate(realDt: number): void {
    this.halfPass(realDt);
    if (!this.pairs.length) {
      this.view.idle(this.mesh);
      return;
    }
    this.view.render(realDt, this.allRings(this.ringList), this.mesh);
  }

  // ─────────────────────────────── half-through (T2-N07-b) ───────────────────────────────
  /** After every system posed its visuals: bodies straddling a disc are drawn cut, their front out of the twin. */
  private halfPass(realDt: number): void {
    const H = this.half;
    H.begin(realDt);
    if (this.pairs.length && PT.halfThrough) {
      const ctx = this.ctx;
      const rings = this.allRings(this.ringList);
      const max = Math.max(0, this.phone ? PT.halfMaxPhone : PT.halfMax);
      let n = 0;
      const mode = ctx.game.mode;
      let mine: THREE.Object3D | null = null;
      try {
        mine = mode === 'car' ? ctx.vehicle.object : mode === 'plane' ? (ctx.planes.visual?.root ?? null) : null;
      } catch {
        mine = null;
      }
      if (mine && n < max) n += this.halfRoot(mine, rings, true);
      for (let i = 0; i < this.hi && n < max; i++) {
        const h = this.hnd[i];
        if (!(h === h)) continue;
        const o = this.rootOf(h);
        if (o && o !== mine) n += this.halfRoot(o, rings, false);
      }
    }
    H.end();
  }

  private halfRoot(root: THREE.Object3D, rings: Ring[], warm: boolean): number {
    if (!root.visible || !root.parent) return 0;
    const H = this.half;
    root.updateWorldMatrix(true, false);
    const e = root.matrixWorld.elements;
    const cx = e[12], cy = e[13], cz = e[14];
    const rad = H.radius(root);
    for (const r of rings) {
      if (r.openTo < 0.5 || r.open < 0.5 || r.tiltT >= 0) continue;
      const to = twin(r);
      if (!to || to.openTo < 0.5 || to.open < 0.5) continue;
      const s = side(r, cx, cy, cz);
      const sign = s >= 0 ? 1 : -1;
      const rr = radial(r, cx, cy, cz);
      if (Math.abs(s) > rad || rr > r.r + rad * 0.25) {
        // getting close: warm the clipped clones (your vehicle) before it gets there
        if (warm && Math.abs(s) < rad + PT.halfWarmDist && rr < r.r + rad + PT.halfWarmDist) {
          H.prepare(root, r, to, 1);
          H.prepare(root, r, to, -1);
        }
        continue;
      }
      return H.draw(root, r, to, sign) ? 1 : 0;
    }
    return 0;
  }

  /** Body handle → its visual root (cached 1 s): your car / plane, sky planes, wreck pieces, budget-tracked meshes. */
  private rootOf(h: number): THREE.Object3D | null {
    const c = this.roots.get(h);
    if (c && this.clock - c.t < 1) return c.o;
    let o: THREE.Object3D | null = null;
    const ctx = this.ctx;
    try {
      const b = ctx.physics.world.getRigidBody(h);
      if (b) {
        if (ctx.vehicle.chassis?.handle === h) o = ctx.vehicle.object;
        if (!o && ctx.game.mode === 'plane' && ctx.planes.currentTracked?.body?.handle === h) o = ctx.planes.visual?.root ?? null;
        if (!o) {
          const tr = missileSystem(ctx)?.traffic;
          if (tr) for (const p of tr.planes) if (!p.gone && p.tracked?.body?.handle === h) o = p.tracked.visual.root;
        }
        if (!o) for (const pc of ctx.breakup.pieces) if (pc.body.handle === h) o = pc.object;
        if (!o) o = ctx.physicsBudget.meshOf?.(b) ?? null;
      }
    } catch {
      o = null;
    }
    if (c) {
      c.o = o;
      c.t = this.clock;
    } else this.roots.set(h, { o, t: this.clock });
    if (this.roots.size > CAP * 2) {
      for (const [k, v] of this.roots) if (this.clock - v.t > 2) this.roots.delete(k);
    }
    return o;
  }
  private readonly roots = new Map<number, { o: THREE.Object3D | null; t: number }>();

  private chipUpdate(realDt: number): void {
    if (this.chipT > 0) this.chipT -= realDt;
    const show = (this.keyDown && !this.keyUsed) || this.chipT > 0;
    if (!show) {
      if (this.chip && this.chip.style.display !== 'none') this.chip.style.display = 'none';
      return;
    }
    if (!this.chip) {
      const el = document.createElement('div');
      el.className = 'feat-portals-chip fade-cine';
      el.dataset.feature = 'portals';
      el.style.cssText =
        'position:fixed;left:50%;top:calc(50% + 34px);transform:translateX(-50%);z-index:15;pointer-events:none;' +
        'font:600 13px/1.3 system-ui,sans-serif;color:#fff4e8;background:rgba(40,28,50,.74);border:1px solid rgba(255,160,90,.6);' +
        'border-radius:12px;padding:4px 10px;white-space:nowrap;text-shadow:0 1px 2px #0008';
      document.body.appendChild(el);
      this.chip = el;
    }
    const p = this.current();
    const w = !p || !p.a ? 'A' : !p.b ? 'B' : p.nextMove.toUpperCase();
    const sig = `${Math.round(this.size)}|${w}|${this.keyFlat ? 1 : 0}`;
    if (sig !== this.chipSig) {
      this.chipSig = sig;
      this.chip.textContent = `🌀 ring ${w} · ${Math.round(this.size)} m${this.keyFlat ? ' · flat' : ''} · wheel = size · hold = shut`;
    }
    if (this.chip.style.display === 'none') this.chip.style.display = '';
  }

  json(): unknown {
    const pairs = this.pairs.map((p) => ({
      id: p.id,
      a: p.a ? this.info(p.a) : null,
      b: p.b ? this.info(p.b) : null,
      size: Math.round(p.a?.r ?? p.b?.r ?? this.size),
      open: !!(p.a && p.b && p.a.openTo > 0.5 && p.b.openTo > 0.5),
      loop: this.isLoop(p) ? p.loopPasses : -1,
      crossings: p.crossings,
    }));
    return { pairs, crossings: this.crossings, inTransit: this.transit.length, candidates: this.slotOf.size, size: Math.round(this.size), liveView: this.view.active, halfThrough: this.half.drawn };
  }

  dispose(): void {
    this.releaseTransit();
    for (const f of this.offs) f();
    this.offs.length = 0;
    window.removeEventListener('wheel', this.onWheel, { capture: true });
    if (BodyInterpolator.snap === this.snapped) BodyInterpolator.snap = null;
    if (this.slowT >= 0) this.ctx.game.holdTimeScale('portals', null);
    const rig = this.ctx.cameraRig as unknown as { extraFov?: number };
    if (typeof rig.extraFov === 'number') rig.extraFov = 0;
    this.ctx.tasks?.cancel?.('portals');
    this.mesh.dispose();
    this.view.dispose();
    this.half.dispose();
    this.chip?.remove();
    this.chip = null;
    this.sound.dispose();
  }
}

const _v0 = { x: 0, y: 0, z: 0 };
const _o = new THREE.Vector3();
const _mp = new THREE.Vector3();

/** The infinite drop keeps its column: in-plane offset halved, sideways speed cut to 20 % on every pass. */
function centre(to: Ring, p: THREE.Vector3, v: THREE.Vector3): void {
  const vn = v.dot(to.n);
  v.addScaledVector(to.n, -vn).multiplyScalar(0.2).addScaledVector(to.n, vn);
  _o.copy(p).sub(to.pos);
  const on = _o.dot(to.n);
  _o.addScaledVector(to.n, -on).multiplyScalar(0.5).addScaledVector(to.n, on);
  p.copy(to.pos).add(_o);
}
