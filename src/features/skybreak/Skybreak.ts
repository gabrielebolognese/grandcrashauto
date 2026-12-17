import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import type { DestructibleHandle } from '../damage/types';
import { G, RAPIER, groups } from '../../core/Physics';
import { reportError } from '../../core/debugOverlay';
import { isMobileDevice } from '../../core/Quality';
import { SKY_UNIFORMS } from '../../world/env/shaders';
import { playerPose } from '../../game/coreCommands';
import { CELL, RAMP } from '../../fx/textures';
import { fxKit, groundAt } from '../meteors/util';
import { addIceGripLayer, removeIceGripLayer } from '../thinice/hook';
import { cellAt, cellI, cellJ, cellPolygon, dirToQ, makeFrame, qToDir, seedOf, type CapFrame } from './cells';
import { SB, type BreakSize, type PanePlan } from './config';
import { MAXV, Panes } from './Panes';
import { ShardRiver } from './ShardRiver';
import { Shell } from './Shell';
import { chimeSound, crackSound, crackTick, groanSound, plantSound, shatterSound, silencePad, sliceSound, whooshSound } from './sound';
import './sky';

/**
 * T4-N06 · Skybreak: ONE break at a time (a new one heals the old instantly). The shell is a sphere of radius S around
 * the break's ground centre C (ABSOLUTE); its cells are the jittered Voronoi of cells.ts around the impact direction.
 *  - crack: the web front grows at 300 m/s along the shell; panes (whole cells) detach on a schedule (outer first for
 *    Crack, random for Shatter): loosen (30 m drop, slight tilt, groan), then an ANALYTIC fall (v = vt tanh(g t / vt),
 *    drift + wind, a slow spin, the tilt easing to the landing plan) → flat = shatter + shard river; edge / plant =
 *    slices the towers it passes (D02 collapse at the cut slab, D06 glass) and plants upright (static collider,
 *    D01-breakable, a W06 trench).
 *  - the hole: open cells draw the void (Shell.cap); the W07 `skybreak` tint grows with it; clouds over it parted.
 *  - behind the sky: the camera above S inside an open cell → the outer dome, `skybreakspace` sky, soft ceiling.
 *  - heal: panes fly home, shards stream up, the cracks close from the rim inward.
 * Everything world-space is ABSOLUTE (x, z) and converted per frame: no originShift handler needed.
 */

const enum St {
  Free = 0,
  Loosen = 1,
  Fall = 2,
  Planting = 3,
  Planted = 4,
  Return = 5,
}

interface Cand {
  set: string;
  lot: number;
  ax: number;
  az: number;
  base: number;
  top: number;
  r: number;
  done: boolean;
}

class Pane {
  st: St = St.Free;
  slot: number;
  cell = -1;
  brk = 0;
  R = 100;
  lx = 50;
  lz = 50;
  /** Home (ABSOLUTE centre, rest orientation). */
  hx = 0;
  hy = 0;
  hz = 0;
  readonly hq = new THREE.Quaternion();
  plan: PanePlan = 'flat';
  t = 0;
  /** Fall start (ABSOLUTE), horizontal velocity, spin, tilt axis (horizontal), angles. */
  x0 = 0;
  y0 = 0;
  z0 = 0;
  vx = 0;
  vz = 0;
  w = 0;
  spin0 = 0;
  ax = 1;
  az = 0;
  beta = 0;
  phiL = 0;
  phiE = 0;
  tf = 10;
  vy = 0;
  /** Current pose (ABSOLUTE). */
  px = 0;
  py = 0;
  pz = 0;
  readonly q = new THREE.Quaternion();
  phi = 0;
  cands: Cand[] = [];
  whoosh = false;
  // planted
  col = 0;
  d01: DestructibleHandle | null = null;
  bornAt = 0;
  sinkFrom = 0;
  sinkTo = 0;
  // return
  rx = 0;
  ry = 0;
  rz = 0;
  readonly rq = new THREE.Quaternion();
  rT = 2;
  constructor(slot: number) {
    this.slot = slot;
  }
}

interface Break {
  id: number;
  size: BreakSize;
  ax: number;
  ay: number;
  az: number;
  S: number;
  cap: number;
  frame: CapFrame;
  t: number;
  grow: number;
  order: number[];
  next: number;
  nextAt: number;
  lastDetach: number;
  phase: 'live' | 'closing' | 'healing';
  k: number;
  healT: number;
  opened: number[];
  /** Shattered cells closing at a time (heal). */
  closeAt: Map<number, number>;
  ticks: number;
  targetCell: number;
  targetX: number;
  targetZ: number;
  forcePlan: PanePlan | null;
}

const UP = new THREE.Vector3(0, 1, 0);
const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _p = new THREE.Vector3();
const _n = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _m = new THREE.Matrix4();
const _x = new THREE.Vector3();
const _z = new THREE.Vector3();
const _rd = new THREE.Vector3(0, -1, 0);
const _hole = new THREE.Vector3();
const _rv = { x: 0, y: 0, z: 0 } as RAPIER_T.Vector3;
const _rt = { x: 0, y: 0, z: 0 } as RAPIER_T.Vector3;
const _qq = new Float64Array(2);
const _poly = new Float64Array(MAXV * 2 + 4);
const _dirs = new Float64Array(MAXV * 3 + 6);
const _cd = new Float64Array(3);
const _sd = new Float64Array(3);
const _s2 = new Float64Array(2);
const rnd = (a: number, b: number): number => a + Math.random() * (b - a);
const smooth = (x: number): number => (x <= 0 ? 0 : x >= 1 ? 1 : x * x * (3 - 2 * x));

type BodyLike = { translation(t?: RAPIER_T.Vector3): RAPIER_T.Vector3; linvel(t?: RAPIER_T.Vector3): RAPIER_T.Vector3; setLinvel(v: RAPIER_T.Vector3, w: boolean): void; isKinematic?(): boolean };

export class SkybreakSystem implements FeatureSystem {
  readonly name = 'skybreak';
  shell: Shell | null = null;
  panes: Panes | null = null;
  rivers: ShardRiver | null = null;
  readonly slots: Pane[] = [];
  brk: Break | null = null;
  private ids = 0;
  time = 0;
  /** Options (god page). */
  keepHole = false;
  nightUp = false;
  /** Behind the sky (camera above the shell inside the hole). */
  outside = false;
  private outsideK = 0;
  private skyH: ReturnType<NonNullable<GameContext['env']['pushSkyOverride']>> = null;
  private spaceH: ReturnType<NonNullable<GameContext['env']['pushSkyOverride']>> = null;
  private skyW = -1;
  private padT = 0;
  climbAssist = false;
  private gammaSet = false;
  private sparkAcc = 0;
  private pendingBreak: Pane[] = [];
  private pendingClear = false;
  private veilEl: HTMLDivElement | null = null;
  private veil = 0;
  private gripOn = false;
  private readonly offs: (() => void)[] = [];
  stats = { breaks: 0, panes: 0, sliced: 0, shattered: 0, planted: 0 };
  /** ?skybreaktest: a crack + a river + the outer dome right after autostart (a smoke run draws every shader once). */
  private test = typeof location !== 'undefined' && new URLSearchParams(location.search).has('skybreaktest');
  private testOuter = 0;
  lastError = '';

  constructor(readonly ctx: GameContext) {}

  init(): void {
    const ctx = this.ctx;
    const phone = isMobileDevice() || ctx.quality.level === 'low';
    const n = phone ? SB.maxPanesPhone : SB.maxPanes;
    for (let i = 0; i < n; i++) this.slots.push(new Pane(i));
    try {
      this.shell = new Shell(ctx);
      this.panes = new Panes(ctx, n);
      this.rivers = new ShardRiver(ctx, phone ? SB.riverShardsPhone : SB.riverShards);
    } catch (err) {
      reportError('[skybreak] init', err);
    }
    this.offs.push(ctx.events.on('physicsBudget.cleanup', () => (this.pendingClear = true)));
    this.offs.push(
      ctx.events.on('damage.restored', (e) => {
        if (!e.near) this.pendingClear = true;
      }),
    );
  }

  // ─────────────────────────────── public API ───────────────────────────────

  get slotCount(): number {
    return this.slots.length;
  }

  /**
   * Break the sky over the LOCAL ground point (x, z): the shell's centre C sits there, the impact straight above.
   * `target` (LOCAL x, z): the first pane falls exactly there (spawned panes). Returns a report.
   */
  crack(x: number, z: number, size: BreakSize, o?: { target?: { x: number; z: number } | null; plan?: PanePlan | null; dir?: THREE.Vector3 | null }): string {
    const ctx = this.ctx;
    if (!this.shell || !this.panes) return 'error: skybreak not ready';
    if (this.brk) this.endBreak(true);
    const off = ctx.origin.offset;
    const gy = groundAt(ctx, x, z);
    const S = SB.shellR;
    const cap = (SB.capDeg[size] * Math.PI) / 180;
    const d = o?.dir ?? UP;
    const seed = (Math.random() * 0xffffff) | 0;
    const frame = makeFrame(d.x, d.y, d.z, SB.cellRad, seed, SB.jitter);
    const b: Break = {
      id: ++this.ids,
      size,
      ax: x + off.x,
      ay: gy,
      az: z + off.z,
      S,
      cap,
      frame,
      t: 0,
      grow: 0,
      order: [],
      next: 0,
      nextAt: SB.firstDelay,
      lastDetach: -1,
      phase: 'live',
      k: 1,
      healT: 0,
      opened: [],
      closeAt: new Map(),
      ticks: 0,
      targetCell: -1,
      targetX: 0,
      targetZ: 0,
      forcePlan: o?.plan ?? null,
    };
    // candidate cells: whole polygon inside the cap
    const cand: { c: number; th: number }[] = [];
    for (let j = -14; j < 14; j++)
      for (let i = -14; i < 14; i++) {
        seedOf(i, j, seed, SB.jitter, _s2);
        const th = Math.sqrt(_s2[0] * _s2[0] + _s2[1] * _s2[1]) * SB.cellRad;
        if (th > cap - SB.cellRad * 0.9) continue;
        cand.push({ c: i + 16 + (j + 16) * 32, th });
      }
    cand.sort((a, b2) => a.th - b2.th);
    const want = Math.min(SB.panes[size], this.slots.length, cand.length);
    const pick = cand.slice(0, want);
    if (size === 'shatter') {
      for (let i = pick.length - 1; i > 0; i--) {
        const k = Math.floor(Math.random() * (i + 1));
        const t = pick[i];
        pick[i] = pick[k];
        pick[k] = t;
      }
    } else pick.sort((a, b2) => b2.th - a.th); // outer ring first
    b.order = pick.map((p) => p.c);
    if (o?.target && pick.length) {
      // the cell straight above the target falls first (and exactly on it)
      b.targetCell = pick.reduce((a, p) => (p.th < a.th ? p : a), pick[0]).c;
      b.order = [b.targetCell, ...b.order.filter((c) => c !== b.targetCell)];
      b.targetX = o.target.x + off.x;
      b.targetZ = o.target.z + off.z;
      b.nextAt = size === 'chip' ? 1.2 : SB.firstDelay;
    }
    this.brk = b;
    this.shell.setFrame(frame, S, cap);
    this.shell.clearOpen();
    this.shell.U.uGrow.value = 0;
    this.shell.U.uWebK.value = 1;
    this.shell.U.uVoidK.value = 1;
    this.stats.breaks++;
    // the moment
    const big = size === 'shatter' ? 1 : size === 'crack' ? 0.6 : 0.25;
    ctx.env.addFlash?.(0.8, 1.2, 0xeaf4ff);
    crackSound(ctx, big);
    ctx.cameraRig.shake(0.12 + big * 0.2, 1.5);
    const cam = ctx.engine.camera;
    cam.getWorldDirection(_v);
    if (_v.y > Math.sin((20 * Math.PI) / 180) && size !== 'chip') ctx.game.slowMo(0.5, 0.5);
    try {
      const capR = S * Math.sin(Math.min(cap, 1.2));
      ctx.env.cloudHole?.(b.ax, b.az, capR, 240);
    } catch {
      /* no clouds */
    }
    try {
      _p.set(x, gy, z);
      ctx.events.emit('npcStartled', { position: _p.clone(), count: 60, scream: size !== 'chip', level: 0.8 });
      ctx.events.emit('bigMoment', { position: _p.set(x, gy + S * 0.9, z).clone(), score: 0.5 + big * 0.4, kind: 'skybreak.crack', radius: 1500 });
    } catch {
      /* no listeners */
    }
    ctx.events.emit('skybreak.crack', { size, x: b.ax, z: b.az });
    return `ok: the sky ${size === 'chip' ? 'chips' : size === 'crack' ? 'cracks' : 'shatters'} over ${Math.round(b.ax)} ${Math.round(b.az)}: ${b.order.length} pane${b.order.length === 1 ? '' : 's'} of ${Math.round(SB.capDeg[size])}° will fall (shell ${S / 1000} km up)`;
  }

  /** One pane on the LOCAL point: detaches an intact cell above it when a break is near, else a chip right above. */
  pane(x: number, z: number, plan: PanePlan | null = null): string {
    const ctx = this.ctx;
    const b = this.brk;
    const off = ctx.origin.offset;
    if (b && b.phase === 'live') {
      // direction from C to the point at shell height: is it inside this break's cap?
      _v.set(x + off.x - b.ax, b.S * 0.8, z + off.z - b.az).normalize();
      const th = dirToQ(b.frame, _v.x, _v.y, _v.z, _qq);
      if (th < b.cap) {
        const c = cellAt(b.frame, _qq[0], _qq[1]);
        if (c >= 0 && this.shell && this.shell.open[c] < 0.5 && !this.slots.some((p) => p.st !== St.Free && p.cell === c && p.brk === b.id)) {
          const prevPlan = b.forcePlan;
          b.forcePlan = plan;
          b.targetX = x + off.x;
          b.targetZ = z + off.z;
          b.targetCell = c;
          const r = this.detach(b, c);
          b.forcePlan = prevPlan;
          return r ? `ok: a pane of sky breaks loose above ${Math.round(x + off.x)} ${Math.round(z + off.z)} (${plan ?? 'any'} landing)` : 'error: no free pane slot';
        }
      }
    }
    const r = this.crack(x, z, 'chip', { target: { x, z }, plan });
    return r.startsWith('error') ? r : `ok: a single pane of sky breaks loose and falls on ${Math.round(x + off.x)} ${Math.round(z + off.z)} (${plan ?? 'any'} landing, ~14 s)`;
  }

  heal(): string {
    const b = this.brk;
    const any = this.slots.some((p) => p.st !== St.Free);
    if (!b && !any && !this.rivers?.t0.some((t) => this.time - t < SB.riverLife)) return 'error: the sky is whole';
    for (const p of this.slots) if (p.st !== St.Free && p.st !== St.Return) this.startReturn(p);
    this.rivers?.healAll();
    if (b) {
      b.phase = 'healing';
      b.healT = 0;
      for (const c of b.opened) if (!this.slots.some((p) => p.st === St.Return && p.cell === c && p.brk === b.id)) b.closeAt.set(c, 4.5 + Math.random() * 1.5);
    }
    chimeSound(this.ctx, true);
    this.climbAssist = false;
    return 'ok: the sky heals: panes fly home, the shards stream up, the cracks close from the rim inward';
  }

  clearAll(): void {
    this.endBreak(true);
    for (const p of this.slots) this.freePane(p);
    this.rivers?.clear();
    this.pendingBreak.length = 0;
    this.climbAssist = false;
  }

  /** The open cell nearest to the impact: ABSOLUTE point on the shell, or null. */
  holePoint(out: THREE.Vector3): THREE.Vector3 | null {
    const b = this.brk;
    if (!b || !this.shell) return null;
    let best = -1, bt = 1e9;
    for (const c of b.opened) {
      if (this.shell.open[c] < 0.5) continue;
      seedOf(cellI(c), cellJ(c), b.frame.seed, b.frame.jitter, _s2);
      const t = _s2[0] * _s2[0] + _s2[1] * _s2[1];
      if (t < bt) {
        bt = t;
        best = c;
      }
    }
    if (best < 0) return null;
    seedOf(cellI(best), cellJ(best), b.frame.seed, b.frame.jitter, _s2);
    qToDir(b.frame, _s2[0], _s2[1], _sd);
    return out.set(b.ax + _sd[0] * b.S, b.ay + _sd[1] * b.S, b.az + _sd[2] * b.S);
  }

  get holeOpen(): boolean {
    return !!this.brk && this.brk.opened.length > 0 && this.brk.phase !== 'healing' && (this.shell?.U.uVoidK.value ?? 0) > 0.3;
  }

  /** `skybreak climb`: a jet 800 m under the hole, nose up, autopilot climbing through it. */
  async climb(): Promise<string> {
    const ctx = this.ctx;
    const h = this.holePoint(_hole);
    if (!h) return 'error: no hole in the sky (skybreak crack first, wait for a pane to fall)';
    const off = ctx.origin.offset;
    const lx = h.x - off.x, lz = h.z - off.z;
    const me = playerPose(ctx).position;
    let dx = lx - me.x, dz = lz - me.z;
    const dl = Math.sqrt(dx * dx + dz * dz);
    if (dl < 1) {
      dx = 0;
      dz = 1;
    } else {
      dx /= dl;
      dz /= dl;
    }
    const back = SB.climbAgl / Math.tan(1.05);
    const px = lx - dx * back, pz = lz - dz * back;
    const gy = groundAt(ctx, px, pz);
    const agl = Math.max(300, h.y - SB.climbAgl - gy);
    const id = ctx.control.active?.id ?? '';
    if (!id.startsWith('plane.')) {
      const r = await ctx.control.become('plane.viper', { agl, speed: 260 });
      if (r.startsWith('error')) return r;
    }
    try {
      ctx.control.place({ position: _p.set(px, gy + agl, pz), velocity: _v.set(dx * 260, 0, dz * 260), yaw: Math.atan2(dx, dz), pitch: 0, agl, grounded: false });
    } catch (err) {
      return `error: ${(err as Error).message}`;
    }
    ctx.planes.setAfterburner?.(true);
    this.climbAssist = true;
    return `ok: jet ${Math.round(SB.climbAgl)} m under the hole (${(h.y / 1000).toFixed(1)} km up), climbing through it on autopilot; pull the stick to take over`;
  }

  status(): Record<string, unknown> {
    const b = this.brk;
    const n = [0, 0, 0, 0, 0, 0];
    for (const p of this.slots) n[p.st]++;
    const h = this.holePoint(_hole);
    return {
      break: b ? { size: b.size, x: Math.round(b.ax), z: Math.round(b.az), phase: b.phase, age: +b.t.toFixed(1), fallen: b.next, of: b.order.length, open: b.opened.length, crack: +(b.grow / Math.max(1e-6, b.cap)).toFixed(2) } : null,
      panes: { loosening: n[1], falling: n[2], planted: n[3] + n[4], returning: n[5], slots: this.slots.length },
      rivers: this.rivers ? [0, 1, 2].filter((k) => this.rivers!.alive(k, SB.riverLife)).length : 0,
      hole: h ? { x: Math.round(h.x), y: Math.round(h.y), z: Math.round(h.z) } : null,
      outside: this.outside,
      keep: this.keepHole,
      nightUp: this.nightUp,
      stats: this.stats,
    };
  }

  // ─────────────────────────────── loop ───────────────────────────────

  fixedUpdate(dt: number): void {
    const ctx = this.ctx;
    const b = this.brk;
    if (!b || ctx.game.mode !== 'plane' || !ctx.planes.active) {
      this.releaseGamma();
      return;
    }
    const body = (ctx.planes as unknown as { body?: BodyLike | null }).body;
    if (!body || body.isKinematic?.()) return;
    const off = ctx.origin.offset;
    const t = body.translation(_rt);
    const rx = t.x + off.x - b.ax, ry = t.y - b.ay, rz = t.z + off.z - b.az;
    const r = Math.sqrt(rx * rx + ry * ry + rz * rz);
    if (r < 1) return;
    const ux = rx / r, uy = ry / r, uz = rz / r;
    const th = dirToQ(b.frame, ux, uy, uz, _qq);
    const inCap = th < b.cap;
    const c = inCap ? cellAt(b.frame, _qq[0], _qq[1]) : -1;
    const open = c >= 0 && !!this.shell && this.shell.open[c] > 0.5 && b.phase !== 'healing';
    const v = body.linvel(_rv);
    let push = 0;
    if (!this.outside) {
      // under the shell: a soft ceiling where it is intact (only inside the cap's footprint)
      if (inCap && !open && r > b.S - 60) push = -1;
    } else if (!open && r < b.S + 60) push = 1;
    else if (this.outside && !inCap && th > b.cap + 0.05) push = -2;
    if (push !== 0) {
      const k = Math.min(1, ((push > 0 ? b.S + 60 - r : r - (b.S - 60)) / 60) * 1.5 + 0.2);
      let nx = ux, ny = uy, nz = uz;
      if (push === -2) {
        // back toward the cap's axis
        nx = b.frame.d0x - ux;
        ny = b.frame.d0y - uy;
        nz = b.frame.d0z - uz;
        const l = Math.sqrt(nx * nx + ny * ny + nz * nz) || 1;
        nx /= l;
        ny /= l;
        nz /= l;
      } else if (push < 0) {
        nx = -ux;
        ny = -uy;
        nz = -uz;
      }
      // remove the velocity into the barrier, then push away
      const into = -(v.x * nx + v.y * ny + v.z * nz);
      const cut = into > 0 ? into * Math.min(1, 3 * dt) * k : 0;
      const a = SB.ceilingPush * k * dt;
      _rv.x = v.x + nx * (cut + a);
      _rv.y = v.y + ny * (cut + a);
      _rv.z = v.z + nz * (cut + a);
      body.setLinvel(_rv, true);
    }
    // climb assist (autopilot pitch toward the hole)
    if (this.climbAssist) {
      const P = ctx.planes;
      if (this.outside || (P.pilotInput ?? 0) > 0.35 || !this.holePoint(_hole)) {
        this.climbAssist = false;
        this.releaseGamma();
      } else {
        const dx = _hole.x - (t.x + off.x), dz = _hole.z - (t.z + off.z), dy = _hole.y + 80 - t.y;
        const gamma = Math.max(0.15, Math.min(1.25, Math.atan2(dy, Math.sqrt(dx * dx + dz * dz))));
        P.autopilotGamma = gamma;
        this.gammaSet = true;
      }
    } else this.releaseGamma();
  }

  private releaseGamma(): void {
    if (!this.gammaSet) return;
    this.gammaSet = false;
    const P = this.ctx.planes;
    if (P.autopilotGamma !== undefined) P.autopilotGamma = null;
  }

  update(dt: number): void {
    const ctx = this.ctx;
    if (!this.shell || !this.panes || !this.rivers) return;
    if (this.pendingClear) {
      this.pendingClear = false;
      this.clearAll();
    }
    this.time += dt;
    const off = ctx.origin.offset;
    if (this.test && this.time > 1 && ctx.game.state === 'driving') {
      this.test = false;
      const me = playerPose(ctx);
      const r = this.crack(me.position.x + me.forward.x * 300, me.position.z + me.forward.z * 300, 'crack');
      if (r.startsWith('error')) reportError('[skybreak] test', r);
      if (this.brk) {
        this.brk.grow = this.brk.cap;
        this.brk.nextAt = 0;
      }
      this.rivers.spawn(me.position.x + off.x + me.forward.x * 25, groundAt(ctx, me.position.x, me.position.z), me.position.z + off.z + me.forward.z * 25, me.forward.x, me.forward.z, 120);
      this.testOuter = 3;
    }
    try {
      this.updateBreak(dt);
      this.updatePanes(dt);
      // D01 hits on planted panes → shatter (queued from the callback)
      while (this.pendingBreak.length) {
        const p = this.pendingBreak.pop()!;
        if (p.st === St.Planted) this.shatterPlanted(p);
      }
    } catch (err) {
      this.lastError = String(err);
      reportError('[skybreak] update', err);
    }
    // the shell's LOCAL centre + rivers
    const b = this.brk;
    if (b) this.shell.update(b.ax - off.x, b.ay, b.az - off.z);
    const hp = this.holePoint(_hole);
    if (hp) _hole.set(hp.x - off.x, hp.y, hp.z - off.z);
    else if (b) _hole.set(b.ax - off.x, b.ay + b.S, b.az - off.z);
    this.rivers.update(dt, off.x, off.z, _hole, SB.riverLife);
    this.gripLayer();
    this.tyreGlitter(dt);
    this.updateOutside(dt);
    this.updateSky();
  }

  uiUpdate(realDt: number): void {
    // the white veil when passing through the shell
    if (this.veil > 0) {
      this.veil = Math.max(0, this.veil - realDt * 1.6);
      const el = this.veilEl ?? this.makeVeil();
      el.style.opacity = this.veil.toFixed(3);
      el.style.display = this.veil > 0.002 ? 'block' : 'none';
    }
  }

  dispose(): void {
    this.clearAll();
    for (const f of this.offs) f();
    this.offs.length = 0;
    if (this.gripOn) removeIceGripLayer(this.grip);
    this.releaseGamma();
    this.shell?.dispose();
    this.panes?.dispose();
    this.rivers?.dispose();
    this.veilEl?.remove();
    this.ctx.env.releaseSkyOverride?.(this.skyH, 0.1);
    this.ctx.env.releaseSkyOverride?.(this.spaceH, 0.1);
  }

  // ─────────────────────────────── the break ───────────────────────────────

  private updateBreak(dt: number): void {
    const b = this.brk;
    const shell = this.shell!;
    if (!b) {
      shell.cap.visible = false;
      return;
    }
    b.t += dt;
    const U = shell.U;
    if (b.phase !== 'healing') {
      const g0 = b.grow;
      b.grow = Math.min(b.cap * 1.05, b.grow + (SB.crackSpeed / b.S) * dt);
      if (b.grow > g0 && b.grow < b.cap && Math.floor(b.grow * 60) !== Math.floor(g0 * 60) && b.ticks++ < 40) crackTick(this.ctx);
    }
    // detaches (only cells the web has reached)
    if (b.phase === 'live' && b.next < b.order.length && shell.open[b.order[b.next]] > 0.5) b.next++; // already fell (a spawned pane)
    if (b.phase === 'live' && b.next < b.order.length && b.t >= b.nextAt) {
      const c = b.order[b.next];
      seedOf(cellI(c), cellJ(c), b.frame.seed, b.frame.jitter, _s2);
      const th = Math.sqrt(_s2[0] * _s2[0] + _s2[1] * _s2[1]) * b.frame.cell;
      if (b.grow >= th + b.frame.cell * 0.6 || b.grow >= b.cap) {
        b.next++;
        this.detach(b, c);
        const iv = SB.interval[b.size] ?? [1.5, 4];
        b.nextAt = b.t + rnd(iv[0], iv[1]);
      }
    }
    // the hole closes by itself once everything fell (unless kept)
    if (b.phase === 'live' && b.next >= b.order.length && b.lastDetach >= 0 && !this.keepHole && b.t - b.lastDetach > SB.holeKeepS) {
      b.phase = 'closing';
      b.k = 1;
    }
    if (b.phase === 'closing') {
      b.k -= dt / SB.holeCloseS;
      if (this.keepHole) {
        b.phase = 'live';
        b.k = 1;
        b.lastDetach = b.t;
      }
      if (b.k <= 0) {
        this.endBreak(false);
        return;
      }
      U.uVoidK.value = b.k;
      U.uWebK.value = b.k;
    } else if (b.phase === 'healing') {
      b.healT += dt;
      // shattered cells close when their dust arrives
      for (const [c, at] of b.closeAt) {
        if (b.healT >= at) {
          shell.setOpen(c, 0);
          b.closeAt.delete(c);
        } else if (b.healT > at - 1) shell.setOpen(c, Math.min(shell.open[c], at - b.healT));
      }
      const returning = this.slots.some((p) => p.st === St.Return && p.brk === b.id);
      if (!returning && b.closeAt.size === 0) {
        b.grow -= (b.cap / Math.max(1, SB.healS * 0.6)) * dt;
        if (b.grow <= 0) {
          chimeSound(this.ctx, false);
          this.endBreak(false);
          return;
        }
      }
      U.uVoidK.value = 1;
      U.uWebK.value = 1;
    } else {
      U.uVoidK.value = 1;
      U.uWebK.value = 1;
    }
    U.uGrow.value = Math.max(0, b.grow);
    shell.cap.visible = !this.outside;
  }

  /** End the break: instant (a new break / clear) drops its falling panes; else only the web goes. */
  private endBreak(instant: boolean): void {
    const b = this.brk;
    if (!b) return;
    if (instant) for (const p of this.slots) if (p.brk === b.id && (p.st === St.Loosen || p.st === St.Fall || p.st === St.Return)) this.freePane(p);
    this.brk = null;
    this.shell?.clearOpen();
    if (this.shell) {
      this.shell.cap.visible = false;
      this.shell.outer.visible = false;
      this.shell.U.uGrow.value = 0;
    }
    if (this.outside) this.setOutside(false);
    this.climbAssist = false;
  }

  /** Cell c of break b comes loose. */
  private detach(b: Break, c: number): Pane | null {
    const ctx = this.ctx;
    let p = this.slots.find((s) => s.st === St.Free);
    if (!p) {
      // the oldest planted pane shatters to make room
      let old: Pane | null = null;
      for (const s of this.slots) if (s.st === St.Planted && (!old || s.bornAt < old.bornAt)) old = s;
      if (!old) return null;
      this.shatterPlanted(old);
      p = this.slots.find((s) => s.st === St.Free);
      if (!p) return null;
    }
    const f = b.frame;
    const i = cellI(c), j = cellJ(c);
    const nv = cellPolygon(f, i, j, _poly, MAXV);
    if (nv < 3) return null;
    // polygon → shell points (relative to C)
    let cxs = 0, cys = 0, czs = 0;
    for (let k = 0; k < nv; k++) {
      qToDir(f, _poly[k * 2], _poly[k * 2 + 1], _dirs, k * 3);
      cxs += _dirs[k * 3];
      cys += _dirs[k * 3 + 1];
      czs += _dirs[k * 3 + 2];
    }
    const cl = Math.sqrt(cxs * cxs + cys * cys + czs * czs) || 1;
    _cd[0] = cxs / cl;
    _cd[1] = cys / cl;
    _cd[2] = czs / cl;
    const S = b.S;
    // frame: n = outward, x = tangent (horizontal-ish), z = x × n … (x, n, z) right-handed: z = x × y
    _n.set(_cd[0], _cd[1], _cd[2]);
    _x.set(0, 0, 1).cross(_n);
    if (_x.lengthSq() < 1e-6) _x.set(1, 0, 0);
    _x.normalize();
    _z.crossVectors(_x, _n).normalize();
    _m.makeBasis(_x, _n, _z);
    p.hq.setFromRotationMatrix(_m);
    // local polygon (x, z) on the tangent plane
    let R = 0, minX = 1e9, maxX = -1e9, minZ = 1e9, maxZ = -1e9;
    for (let k = 0; k < nv; k++) {
      _v.set(_dirs[k * 3] - _cd[0], _dirs[k * 3 + 1] - _cd[1], _dirs[k * 3 + 2] - _cd[2]).multiplyScalar(S);
      const lx = _v.dot(_x), lz = _v.dot(_z);
      _poly[k * 2] = lx;
      _poly[k * 2 + 1] = lz;
      R = Math.max(R, Math.sqrt(lx * lx + lz * lz));
      minX = Math.min(minX, lx);
      maxX = Math.max(maxX, lx);
      minZ = Math.min(minZ, lz);
      maxZ = Math.max(maxZ, lz);
    }
    // the triangle fan winds CCW seen from +Y (x right, z toward the viewer = (x, z) clockwise): DoubleSide anyway
    this.panes!.setShape(p.slot, _poly, nv, _dirs, _cd, SB.thickness);
    p.st = St.Loosen;
    p.cell = c;
    p.brk = b.id;
    p.R = R;
    p.lx = (maxX - minX) / 2;
    p.lz = (maxZ - minZ) / 2;
    p.hx = b.ax + _cd[0] * S;
    p.hy = b.ay + _cd[1] * S;
    p.hz = b.az + _cd[2] * S;
    p.t = 0;
    p.whoosh = false;
    p.cands.length = 0;
    p.px = p.hx;
    p.py = p.hy;
    p.pz = p.hz;
    p.q.copy(p.hq);
    p.phi = 0;
    // tilt axis = horizontal, perpendicular to the outward lean
    const hl = Math.sqrt(_cd[0] * _cd[0] + _cd[2] * _cd[2]);
    if (hl > 0.03) {
      // up × n: rotating by +φ about it tilts the normal further from up
      p.ax = _cd[2] / hl;
      p.az = -_cd[0] / hl;
    } else {
      const a = Math.random() * Math.PI * 2;
      p.ax = Math.cos(a);
      p.az = Math.sin(a);
    }
    p.beta = Math.acos(Math.max(-1, Math.min(1, _cd[1])));
    p.phiL = rnd(0.04, 0.09);
    p.w = rnd(-SB.spin, SB.spin);
    p.spin0 = 0;
    // horizontal drift: outward + wind (or straight onto a target)
    const w = this.ctx.env.wind;
    p.vx = (hl > 0.03 ? (_cd[0] / hl) * SB.drift : 0) + (w ? w.x * SB.windK : 0);
    p.vz = (hl > 0.03 ? (_cd[2] / hl) * SB.drift : 0) + (w ? w.z * SB.windK : 0);
    // the loosened start point (30 m inward along −n)
    p.x0 = p.hx - _cd[0] * SB.loosenDrop;
    p.y0 = p.hy - _cd[1] * SB.loosenDrop;
    p.z0 = p.hz - _cd[2] * SB.loosenDrop;
    // plan + landing prediction
    const off = ctx.origin.offset;
    const targeted = b.targetCell === c;
    p.plan = b.forcePlan ?? 'flat';
    this.predict(p, targeted ? b.targetX : NaN, targeted ? b.targetZ : NaN);
    const lx = p.x0 + p.vx * p.tf - off.x, lz = p.z0 + p.vz * p.tf - off.z;
    this.gatherCands(p, lx, lz);
    if (!b.forcePlan) {
      if (p.cands.length && Math.random() < 0.85) p.plan = 'edge';
      else {
        const r = Math.random();
        p.plan = r < 0.5 ? 'flat' : r < 0.75 ? 'plant' : 'edge';
      }
    }
    this.setPlanAngle(p);
    this.predict(p, targeted ? b.targetX : NaN, targeted ? b.targetZ : NaN);
    if (targeted) b.targetCell = -1;
    // open the void behind it
    this.shell!.setOpen(c, 1);
    b.opened.push(c);
    b.lastDetach = b.t;
    this.stats.panes++;
    _p.set(p.hx - off.x, p.hy, p.hz - off.z);
    groanSound(ctx, _p);
    ctx.events.emit('skybreak.pane', { x: p.hx, z: p.hz, plan: p.plan });
    if (b.next <= 1) {
      try {
        ctx.events.emit('bigMoment', { position: _p.clone(), score: 0.6, kind: 'skybreak.pane', radius: Math.max(200, p.R * 2), predictedAt: SB.loosenS + p.tf });
      } catch {
        /* no director */
      }
    }
    return p;
  }

  private setPlanAngle(p: Pane): void {
    let T: number;
    switch (p.plan) {
      case 'edge':
        T = Math.PI / 2 + rnd(-0.2, 0.2);
        break;
      case 'plant':
        T = Math.PI / 2 + (Math.random() < 0.5 ? -1 : 1) * rnd(0.62, 0.85);
        break;
      default:
        T = this.nightUp ? rnd(0, 0.25) : Math.PI - rnd(0, 0.25);
    }
    p.phiE = T - p.beta;
  }

  private lowOff(p: Pane, T: number): number {
    return p.R * Math.abs(Math.sin(T)) + (SB.thickness / 2) * Math.abs(Math.cos(T));
  }

  /** Fall time to the ground (analytic quadratic drag); a target (ABSOLUTE) bends the drift onto it. */
  private predict(p: Pane, tx: number, tz: number): void {
    const ctx = this.ctx;
    const off = ctx.origin.offset;
    const g = SB.gravity, vt = SB.terminal;
    const low = this.lowOff(p, p.beta + p.phiE);
    let gx = p.x0 + p.vx * p.tf, gz = p.z0 + p.vz * p.tf;
    for (let it = 0; it < 2; it++) {
      const gy = groundAt(ctx, gx - off.x, gz - off.z);
      const H = Math.max(10, p.y0 - gy - low);
      p.tf = (vt / g) * Math.acosh(Math.exp((H * g) / (vt * vt)));
      if (Number.isFinite(tx)) {
        p.vx = (tx - p.x0) / p.tf;
        p.vz = (tz - p.z0) / p.tf;
      }
      gx = p.x0 + p.vx * p.tf;
      gz = p.z0 + p.vz * p.tf;
    }
  }

  /** Towers along the predicted landing (D02 sections, tallest per lot, ABSOLUTE). */
  private gatherCands(p: Pane, lx: number, lz: number): void {
    const cd = this.ctx.cityDamage;
    if (!cd) return;
    const off = this.ctx.origin.offset;
    _p.set(lx, 0, lz);
    try {
      cd.forEachSection(_p, p.R + 30, (set, lot, s) => {
        const top = s.y + s.h;
        if (s.h < SB.sliceMinH) return;
        const ax = s.cx + off.x, az = s.cz + off.z;
        const ex = p.cands.find((c) => c.set === set && c.lot === lot);
        const r = 0.5 * Math.sqrt(s.w * s.w + s.d * s.d);
        if (ex) {
          if (top > ex.top) {
            ex.top = top;
            ex.ax = ax;
            ex.az = az;
            ex.r = r;
          }
          return;
        }
        if (p.cands.length < 8) p.cands.push({ set, lot, ax, az, base: s.y, top, r, done: false });
      });
    } catch (err) {
      reportError('[skybreak] towers', err);
    }
  }

  // ─────────────────────────────── panes ───────────────────────────────

  private updatePanes(dt: number): void {
    const panes = this.panes!;
    const off = this.ctx.origin.offset;
    let any = false;
    for (const p of this.slots) {
      if (p.st === St.Free) continue;
      p.t += dt;
      switch (p.st) {
        case St.Loosen:
          this.stepLoosen(p);
          break;
        case St.Fall:
          this.stepFall(p, dt);
          break;
        case St.Planting:
          this.stepPlanting(p);
          break;
        case St.Return:
          this.stepReturn(p);
          break;
        default:
          break;
      }
      if ((p.st as St) === St.Free) {
        panes.hide(p.slot);
        continue;
      }
      any = true;
      panes.setPose(p.slot, p.px - off.x, p.py, p.pz - off.z, p.q, 1);
    }
    panes.commit(any);
  }

  /** q = spin(Y) · tilt(axis, φ) · home. */
  private orient(p: Pane, phi: number, spin: number): void {
    _v.set(p.ax, 0, p.az);
    _q.setFromAxisAngle(_v, phi);
    _q2.setFromAxisAngle(UP, spin);
    p.q.copy(_q2).multiply(_q).multiply(p.hq);
    p.phi = phi;
  }

  private stepLoosen(p: Pane): void {
    const k = smooth(p.t / SB.loosenS);
    p.px = p.hx + (p.x0 - p.hx) * k;
    p.py = p.hy + (p.y0 - p.hy) * k;
    p.pz = p.hz + (p.z0 - p.hz) * k;
    this.orient(p, p.phiL * k, 0);
    if (p.t >= SB.loosenS) {
      p.st = St.Fall;
      p.t = 0;
    }
  }

  private stepFall(p: Pane, dt: number): void {
    const ctx = this.ctx;
    const g = SB.gravity, vt = SB.terminal;
    const t = p.t;
    const drop = ((vt * vt) / g) * Math.log(Math.cosh((g * t) / vt));
    p.vy = vt * Math.tanh((g * t) / vt);
    const py0 = p.py;
    p.px = p.x0 + p.vx * t;
    p.py = p.y0 - drop;
    p.pz = p.z0 + p.vz * t;
    const k = smooth(t / Math.max(0.5, p.tf * 0.92));
    const phi = p.phiL + (p.phiE - p.phiL) * k;
    this.orient(p, phi, p.w * t);
    const off = ctx.origin.offset;
    const lx = p.px - off.x, lz = p.pz - off.z;
    const T = p.beta + phi;
    const low = p.py - this.lowOff(p, T);
    const gy = groundAt(ctx, lx, lz);
    const agl = low - gy;
    // whoosh when it passes low near the camera
    if (!p.whoosh && agl < 500) {
      const cam = ctx.engine.camera.position;
      const d2 = (cam.x - lx) ** 2 + (cam.z - lz) ** 2;
      if (d2 < 900 * 900) {
        p.whoosh = true;
        _p.set(lx, Math.max(gy + 50, low), lz);
        whooshSound(ctx, _p);
      }
    }
    if (agl > 450) return;
    const tiltH = (Math.min(Math.abs(T) % Math.PI, Math.PI - (Math.abs(T) % Math.PI)) * 180) / Math.PI;
    // edge-first through towers: slice
    if (tiltH > SB.flatMax && p.cands.length) this.sliceCheck(p, lx, lz, low, T);
    // flat onto a roof / deck: one ray down from the low point
    if (tiltH <= SB.flatMax && agl > 4) {
      const step = (py0 - p.py) + 4;
      _v.set(lx, low + 2, lz);
      try {
        const hit = ctx.physics.raycast(_v, _rd, step, groups(G.ALL, G.WORLD));
        if (hit && low + 2 - hit.toi > gy + 4) {
          this.land(p, lx, low + 2 - hit.toi, lz, tiltH);
          return;
        }
      } catch {
        /* physics not ready */
      }
    }
    if (agl <= 0.5) this.land(p, lx, gy, lz, tiltH);
    void dt;
  }

  private sliceCheck(p: Pane, lx: number, lz: number, low: number, T: number): void {
    const ctx = this.ctx;
    const off = ctx.origin.offset;
    // the pane's horizontal in-plane axis: h = up × n (n = current normal)
    _n.set(0, 1, 0).applyQuaternion(p.q);
    _v.crossVectors(UP, _n);
    const hl = Math.sqrt(_v.x * _v.x + _v.z * _v.z);
    const hx = hl > 1e-4 ? _v.x / hl : 1, hz = hl > 1e-4 ? _v.z / hl : 0;
    const half = p.R * Math.min(1, 0.6 + 0.4 * Math.abs(Math.sin(T)));
    for (const c of p.cands) {
      if (c.done || low > c.top || low < c.base + 6) continue;
      const cx = c.ax - off.x, cz = c.az - off.z;
      // distance from the tower axis to the pane's footprint segment
      const rx = cx - lx, rz = cz - lz;
      const s = Math.max(-half, Math.min(half, rx * hx + rz * hz));
      const dx = rx - hx * s, dz = rz - hz * s;
      if (dx * dx + dz * dz > (c.r * 0.9 + SB.thickness) ** 2) continue;
      c.done = true;
      this.slice(p, c, cx, cz, low);
    }
  }

  private slice(p: Pane, c: Cand, cx: number, cz: number, low: number): void {
    const ctx = this.ctx;
    const cd = ctx.cityDamage;
    const h = c.top - c.base;
    const cutY = Math.min(c.top - 8, Math.max(low, c.base + h * rnd(0.42, 0.68)));
    _p.set(cx, cutY, cz);
    try {
      ctx.damage?.apply({ position: _p, radius: c.r + 6, impulse: 40, damage: 2600, kind: 'crush', source: 'skybreak.slice', sourceRef: this });
    } catch {
      /* no D01 */
    }
    ctx.glass?.shatterSphere(_p, c.r * 1.6 + 30, { speed: 400, source: 'skybreak' });
    if (cd) {
      try {
        const n = cd.slabs(c.set, c.lot);
        if (n > 1) cd.collapse(c.set, c.lot, Math.max(1, Math.min(n - 1, Math.round((n * (cutY - c.base)) / Math.max(1, h)))));
      } catch (err) {
        reportError('[skybreak] slice', err);
      }
    }
    const tint = this.skyTint();
    _v2.set(0, -20, 0);
    ctx.glass?.shardBurst(_p, 3.5, tint, _v2);
    ctx.fx.dust(_p, 4, 0xc9c2d8);
    const kit = fxKit(ctx);
    if (kit) for (let k = 0; k < 24; k++) this.glint(kit, cx + rnd(-c.r, c.r), cutY + rnd(-3, 3), cz + rnd(-c.r, c.r), rnd(-14, 14), rnd(-4, 10), rnd(-14, 14), 1.4);
    sliceSound(ctx, _p);
    ctx.cameraRig.shake(0.25, 1.2);
    this.stats.sliced++;
    try {
      ctx.events.emit('bigMoment', { position: _p.clone(), score: 0.8, kind: 'skybreak.slice', radius: Math.max(40, h * 0.6) });
    } catch {
      /* no director */
    }
    this.nearSlowMo(cx, cz);
    void p;
  }

  /** The low point touched something solid at LOCAL (x, y, z). */
  private land(p: Pane, x: number, y: number, z: number, tiltH: number): void {
    if (tiltH <= SB.flatMax) this.shatterAt(p, x, y, z);
    else this.plant(p, y);
  }

  private shatterAt(p: Pane, x: number, y: number, z: number): void {
    const ctx = this.ctx;
    const off = ctx.origin.offset;
    const size = p.R * 2;
    _p.set(x, y + 1, z);
    try {
      ctx.damage?.apply({ position: _p, radius: Math.max(20, size / 3), innerRadius: 0, impulse: SB.shatterImpulse, damage: SB.shatterDamage, kind: 'impact', source: 'skybreak.shatter', sourceRef: this, falloff: 'smooth' });
    } catch {
      /* no D01 */
    }
    try {
      ctx.features.shockwave?.spawn({ position: _p.clone(), tier: 'small', reach: Math.max(120, size), source: 'skybreak', damage: false, strength: 0.7 });
    } catch {
      /* no F02 */
    }
    ctx.glass?.shatterSphere(_p, Math.max(40, size * 0.6), { speed: 300, source: 'skybreak' });
    const tint = this.skyTint();
    for (let k = 0; k < 3; k++) {
      _v.set(x + rnd(-p.R, p.R) * 0.4, y + 1.5, z + rnd(-p.R, p.R) * 0.4);
      _v2.set(rnd(-8, 8), rnd(6, 14), rnd(-8, 8));
      ctx.glass?.shardBurst(_v, 3, tint, _v2.clone());
    }
    ctx.fx.dust(_p, 5, 0xd8dcf0);
    const kit = fxKit(ctx);
    if (kit) for (let k = 0; k < 60; k++) this.glint(kit, x + rnd(-p.R, p.R) * 0.5, y + 1, z + rnd(-p.R, p.R) * 0.5, rnd(-25, 25), rnd(3, 22), rnd(-25, 25), 1.8);
    // the river slides along the pane's drift (or away from the shell's centre)
    const b = this.brk;
    let dx = p.vx, dz = p.vz;
    if (dx * dx + dz * dz < 4 && b) {
      dx = x + off.x - b.ax;
      dz = z + off.z - b.az;
    }
    this.rivers?.spawn(x + off.x, y, z + off.z, dx, dz, Math.min(SB.riverReach[1], Math.max(SB.riverReach[0], p.R * 1.2)));
    shatterSound(ctx, _p, size);
    ctx.cameraRig.shake(0.3, 1.4);
    ctx.events.emit('vibrate', { pattern: [80, 40, 160] });
    this.stats.shattered++;
    try {
      ctx.events.emit('bigMoment', { position: _p.clone(), score: 0.75, kind: 'skybreak.shatter', radius: Math.max(60, p.R) });
    } catch {
      /* no director */
    }
    this.nearSlowMo(x, z);
    this.freePane(p);
  }

  private plant(p: Pane, gy: number): void {
    const T = p.beta + p.phi;
    const low = this.lowOff(p, T);
    const bury = rnd(SB.bury[0], SB.bury[1]);
    p.st = St.Planting;
    p.t = 0;
    p.sinkFrom = p.py;
    p.sinkTo = gy + low * (1 - 2 * bury);
    const ctx = this.ctx;
    const off = ctx.origin.offset;
    const lx = p.px - off.x, lz = p.pz - off.z;
    _p.set(lx, gy + 2, lz);
    // footprint line (horizontal in-plane axis)
    _n.set(0, 1, 0).applyQuaternion(p.q);
    _v.crossVectors(UP, _n);
    const hl = Math.sqrt(_v.x * _v.x + _v.z * _v.z);
    const hx = hl > 1e-4 ? _v.x / hl : 1, hz = hl > 1e-4 ? _v.z / hl : 0;
    try {
      ctx.damage?.chain({ points: [new THREE.Vector3(lx - hx * p.R * 0.8, gy + 2, lz - hz * p.R * 0.8), new THREE.Vector3(lx + hx * p.R * 0.8, gy + 2, lz + hz * p.R * 0.8)], speed: 900, spacing: 18, input: { radius: 14, impulse: 30, damage: 1200, kind: 'crush', source: 'skybreak.plant', sourceRef: this } });
    } catch {
      /* no D01 */
    }
    try {
      ctx.terrain?.addModifier?.({ kind: 'trench', ax: p.px - hx * p.R * 0.85, az: p.pz - hz * p.R * 0.85, r: 7, depth: 2.5, rim: 1.2, dirX: hx, dirZ: hz, len: p.R * 1.7, source: 'T4-N06' });
    } catch {
      /* no W06 */
    }
    ctx.fx.dust(_p, 6, 0xbdb3a8);
    try {
      ctx.features.shockwave?.spawn({ position: _p.clone(), tier: 'small', reach: Math.max(90, p.R), source: 'skybreak', damage: false, strength: 0.5 });
    } catch {
      /* no F02 */
    }
    plantSound(ctx, _p);
    ctx.cameraRig.shake(0.22, 1.2);
    this.nearSlowMo(lx, lz);
    try {
      ctx.events.emit('bigMoment', { position: _p.clone(), score: 0.65, kind: 'skybreak.plant', radius: Math.max(60, p.R) });
    } catch {
      /* no director */
    }
  }

  private stepPlanting(p: Pane): void {
    const k = smooth(p.t / 0.4);
    p.py = p.sinkFrom + (p.sinkTo - p.sinkFrom) * k;
    if (p.t < 0.4) return;
    p.st = St.Planted;
    p.bornAt = this.time;
    this.stats.planted++;
    // ≤ maxPlanted: the oldest shatters
    let n = 0;
    let old: Pane | null = null;
    for (const s of this.slots)
      if (s.st === St.Planted) {
        n++;
        if (s !== p && (!old || s.bornAt < old.bornAt)) old = s;
      }
    if (n > SB.maxPlanted && old) this.shatterPlanted(old);
    this.makeSolid(p);
  }

  /** The planted pane becomes a static monolith: a streamed cuboid collider + a D01 handle (big hits shatter it). */
  private makeSolid(p: Pane): void {
    const ctx = this.ctx;
    const R = p.R;
    const ax = p.px, ay = p.py, az = p.pz;
    const qx = p.q.x, qy = p.q.y, qz = p.q.z, qw = p.q.w;
    const hx = p.lx * 0.85, hy = SB.thickness / 2, hz = p.lz * 0.85;
    try {
      p.col = ctx.colliders.addStatic('skybreak', { minX: ax - R, minY: ay - R, minZ: az - R, maxX: ax + R, maxY: ay + R, maxZ: az + R }, () => {
        const o = ctx.origin.offset;
        const desc = RAPIER.ColliderDesc.cuboid(hx, hy, hz)
          .setTranslation(ax - o.x, ay, az - o.z)
          .setRotation({ x: qx, y: qy, z: qz, w: qw })
          .setCollisionGroups(groups(G.WORLD, G.ALL))
          .setFriction(0.9);
        const col = ctx.physics.world.createCollider(desc);
        ctx.physics.tag(col, { kind: 'misc', material: 'glass', data: 'skypane' });
        return [col];
      });
    } catch (err) {
      reportError('[skybreak] collider', err);
      p.col = 0;
    }
    if (ctx.damage) {
      const off = ctx.origin.offset;
      try {
        p.d01 = ctx.damage.register({
          kind: 'glass',
          material: 'glass',
          center: new THREE.Vector3(ax - off.x, ay, az - off.z),
          radius: R * 0.75,
          hp: Infinity,
          noTarget: true,
          owner: this,
          height: R,
          onHit: (_h, hit) => {
            if (hit.amount >= 350 && !this.pendingBreak.includes(p)) this.pendingBreak.push(p);
          },
        });
      } catch (err) {
        reportError('[skybreak] d01', err);
        p.d01 = null;
      }
    }
  }

  private unsolid(p: Pane): void {
    if (p.col > 0) {
      try {
        this.ctx.colliders.remove(p.col);
      } catch {
        /* gone */
      }
    }
    p.col = 0;
    if (p.d01) {
      try {
        p.d01.unregister();
      } catch {
        /* gone */
      }
    }
    p.d01 = null;
  }

  /** A planted pane breaks (a big hit, the planted cap): flat shatter where it stands. */
  private shatterPlanted(p: Pane): void {
    const off = this.ctx.origin.offset;
    this.unsolid(p);
    const lx = p.px - off.x, lz = p.pz - off.z;
    this.shatterAt(p, lx, groundAt(this.ctx, lx, lz), lz);
  }

  private startReturn(p: Pane): void {
    this.unsolid(p);
    p.st = St.Return;
    p.t = 0;
    p.rx = p.px;
    p.ry = p.py;
    p.rz = p.pz;
    p.rq.copy(p.q);
    p.rT = Math.min(SB.healS, 2 + Math.max(0, p.hy - p.py) / 900);
  }

  private stepReturn(p: Pane): void {
    const k = smooth(p.t / p.rT);
    // a slight arc
    const lift = Math.sin(k * Math.PI) * 60;
    p.px = p.rx + (p.hx - p.rx) * k;
    p.py = p.ry + (p.hy - p.ry) * k + lift;
    p.pz = p.rz + (p.hz - p.rz) * k;
    p.q.slerpQuaternions(p.rq, p.hq, k);
    if (p.t < p.rT) return;
    const b = this.brk;
    if (b && b.id === p.brk) this.shell?.setOpen(p.cell, 0);
    this.freePane(p);
  }

  private freePane(p: Pane): void {
    if (p.st === St.Free) return;
    this.unsolid(p);
    p.st = St.Free;
    p.cell = -1;
    p.cands.length = 0;
    this.panes?.hide(p.slot);
  }

  // ─────────────────────────────── shard river: grip + glitter ───────────────────────────────

  private readonly grip = (x: number, y: number, z: number): number => {
    const r = this.rivers;
    if (!r) return 0;
    const off = this.ctx.origin.offset;
    return r.riverAt(x, y, z, off.x, off.z, SB.riverLife) >= 0 ? SB.riverGrip : 0;
  };

  private gripLayer(): void {
    const r = this.rivers!;
    const live = r.alive(0, SB.riverLife) || r.alive(1, SB.riverLife) || r.alive(2, SB.riverLife);
    if (live && !this.gripOn) {
      addIceGripLayer(this.grip);
      this.gripOn = true;
    } else if (!live && this.gripOn) {
      removeIceGripLayer(this.grip);
      this.gripOn = false;
    }
  }

  private tyreGlitter(dt: number): void {
    const ctx = this.ctx;
    if (!this.gripOn || ctx.game.mode !== 'car') return;
    const me = playerPose(ctx);
    const v = me.velocity;
    const sp2 = v.x * v.x + v.z * v.z;
    if (sp2 < 25) return;
    const off = ctx.origin.offset;
    const p = me.position;
    if (this.rivers!.riverAt(p.x, p.y, p.z, off.x, off.z, SB.riverLife) < 0) return;
    const kit = fxKit(ctx);
    if (!kit) return;
    // ≤ 1 per wheel per 0.1 s
    this.sparkAcc += dt;
    if (this.sparkAcc < 0.1) return;
    this.sparkAcc = 0;
    const sp = Math.sqrt(sp2);
    const fx = me.forward.x, fz = me.forward.z;
    for (let w = 0; w < 4; w++) {
      const side = w % 2 === 0 ? 1 : -1;
      const along = w < 2 ? 1.3 : -1.3;
      const wx = p.x + fx * along + fz * side * 0.85;
      const wz = p.z + fz * along - fx * side * 0.85;
      this.glint(kit, wx, p.y + 0.2, wz, -fx * sp * 0.25 + rnd(-2, 2), rnd(1.5, 4) + sp * 0.05, -fz * sp * 0.25 + rnd(-2, 2), 0.9);
    }
  }

  private glint(kit: NonNullable<ReturnType<typeof fxKit>>, x: number, y: number, z: number, vx: number, vy: number, vz: number, size: number): void {
    const s = kit.s.reset();
    s.x = x;
    s.y = y;
    s.z = z;
    s.vx = vx;
    s.vy = vy;
    s.vz = vz;
    s.ay = -9.8;
    s.drag = 0.4;
    s.life = rnd(0.5, 1.1);
    s.size0 = 0.25 * size;
    s.size1 = 0.1 * size;
    s.cell = CELL.STAR;
    s.ramp = RAMP.GLASS;
    s.tint(0.75, 0.9, 1, 1);
    kit.glow.emit(s, kit.time);
  }

  // ─────────────────────────────── behind the sky ───────────────────────────────

  private updateOutside(dt: number): void {
    const ctx = this.ctx;
    const b = this.brk;
    const shell = this.shell!;
    if (!b) {
      if (this.outside) this.setOutside(false);
      shell.outer.visible = false;
      return;
    }
    const cam = ctx.engine.camera.position;
    const off = ctx.origin.offset;
    const rx = cam.x + off.x - b.ax, ry = cam.y - b.ay, rz = cam.z + off.z - b.az;
    const r = Math.sqrt(rx * rx + ry * ry + rz * rz);
    if (r < 1) return;
    const th = dirToQ(b.frame, rx / r, ry / r, rz / r, _qq);
    const c = th < b.cap ? cellAt(b.frame, _qq[0], _qq[1]) : -1;
    const open = c >= 0 && shell.open[c] > 0.5;
    if (!this.outside && r > b.S && open) this.setOutside(true);
    else if (this.outside && r < b.S - 5) this.setOutside(false);
    shell.outer.visible = this.outside || this.testOuter > 0;
    shell.cap.visible = !this.outside && !!this.brk;
    if (this.testOuter > 0) this.testOuter -= dt;
    if (this.outside) {
      this.padT -= dt;
      if (this.padT <= 0) {
        this.padT = 6;
        silencePad(ctx);
      }
    }
    this.outsideK += ((this.outside ? 1 : 0) - this.outsideK) * Math.min(1, dt * 2);
  }

  private setOutside(on: boolean): void {
    if (this.outside === on) return;
    const ctx = this.ctx;
    this.outside = on;
    this.veil = 1;
    chimeSound(ctx, on);
    if (on) {
      this.spaceH = ctx.env.pushSkyOverride?.('skybreakspace', 1, 0.6) ?? null;
      this.padT = 0;
      ctx.events.emit('toast', { text: '✨ Behind the sky. Dive back through the hole.', ms: 3200 });
      ctx.events.emit('skybreak.outside', { on: true });
    } else {
      ctx.env.releaseSkyOverride?.(this.spaceH, 0.6);
      this.spaceH = null;
      ctx.events.emit('skybreak.outside', { on: false });
    }
  }

  private makeVeil(): HTMLDivElement {
    const el = document.createElement('div');
    el.className = 'keep';
    el.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:40;display:none;background:radial-gradient(circle at 50% 50%, rgba(255,255,255,0.95), rgba(220,235,255,0.85));opacity:0';
    document.body.appendChild(el);
    this.veilEl = el;
    return el;
  }

  /** W07 tint: violet cast × hole fraction (≤ skyWeight). */
  private updateSky(): void {
    const ctx = this.ctx;
    const b = this.brk;
    const frac = b ? Math.min(1, b.opened.length / 12) * (this.shell?.U.uVoidK.value ?? 0) * (b.phase === 'healing' ? Math.max(0, b.grow / b.cap) : 1) : 0;
    const w = Math.round(frac * SB.skyWeight * 50) / 50;
    if (w === this.skyW) return;
    this.skyW = w;
    if (w > 0) {
      if (!this.skyH) this.skyH = ctx.env.pushSkyOverride?.('skybreak', w, 3) ?? null;
      else ctx.env.setSkyOverrideWeight?.(this.skyH, w);
    } else if (this.skyH) {
      ctx.env.releaseSkyOverride?.(this.skyH, 3);
      this.skyH = null;
    }
  }

  // ─────────────────────────────── misc ───────────────────────────────

  private skyTint(): number {
    const c = SKY_UNIFORMS.uSkyMid.value;
    const r = Math.min(1, c.r * 0.6 + 0.35), g = Math.min(1, c.g * 0.6 + 0.45), bl = Math.min(1, c.b * 0.6 + 0.55);
    return ((Math.round(r * 255) << 16) | (Math.round(g * 255) << 8) | Math.round(bl * 255)) >>> 0;
  }

  private nearSlowMo(x: number, z: number): void {
    const me = playerPose(this.ctx).position;
    const d2 = (me.x - x) ** 2 + (me.z - z) ** 2;
    if (d2 < SB.slowMoReach * SB.slowMoReach) this.ctx.game.slowMo(0.35, 0.9);
  }
}
