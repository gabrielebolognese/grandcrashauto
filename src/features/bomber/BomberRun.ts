import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import type { GameContext } from '../../game/contracts';
import { CONFIG } from '../../config';
import { naturalHeightAbs } from '../../missiles/ground';
import type { SkyPlane } from '../../missiles/AirTraffic';
import type { SkyCtrl } from '../../missiles/skyTraffic';
import type { WeaponDef } from '../weapons/types';
import type { Weapons } from '../weapons/Weapons';
import type { StrikeSound } from '../airstrikes/sound';
import { playerAt, surfaceAt, type DangerFlash } from '../airstrikes/util';
import { len2, len3 } from '../../core/math';
import { BCFG } from './config';
import { BAY_BLAST, BOMB250, BOMB_DUD, BOMB_INC } from './defs';
import { RouteCtrl, SlotFollower } from './route';

/**
 * P06 · BOMBER RUNS. A line A→B (ABSOLUTE) becomes a run: the Stormcrow B-12 (a P04 sky plane: `skyTraffic.adopt` +
 * `pin` + `control`) appears `spawnDist` before the release start on the line's extension at h (the highest ground
 * along the line and 3 km before it + 900 m; low 450, high 2,500), two Viper escorts on its wings, flies the route
 * [spawn, release start, release end, exit] (RouteCtrl: on the line, turn ≤ 3°/s, climb ≤ 8 m/s), opens the bay
 * 3 km out, and drops a bomb whenever its along-line position passes that bomb's release point (= its impact point −
 * the exact horizontal fall distance, simulated with X01's own dropped-projectile integrator, drag included). The
 * explosions walk from A to B. The last bomb is a dud (Dud.ts). Shot down mid-run with bombs left = FULL-BAY CRASH
 * (every bomb left goes at once where the wreck comes down). Positions kept ABSOLUTE; LOCAL = absolute − offset.
 */

export type RunPhase = 'inbound' | 'bay' | 'release' | 'exit' | 'done';

export interface RunOpts {
  ax: number;
  az: number;
  bx: number;
  bz: number;
  name: string;
  alt?: 'low' | 'high' | 'normal';
  incendiary?: boolean;
  escort?: boolean;
}

interface Bomb {
  /** Along-line position of the impact (m from A), ABSOLUTE impact point, LOCAL-y surface there. */
  s: number;
  ax: number;
  az: number;
  gy: number;
  /** Fall time and horizontal fall distance from the release height; the along-line release point. */
  tf: number;
  xf: number;
  rel: number;
  dud: boolean;
}

export interface BomberRunState {
  id: number;
  name: string;
  ax: number;
  az: number;
  bx: number;
  bz: number;
  /** Unit direction A→B, right-hand vector, length. */
  dx: number;
  dz: number;
  rx: number;
  rz: number;
  len: number;
  /** Flight height (absolute y = LOCAL y), speed, highest ground. */
  alt: number;
  v: number;
  hi: number;
  bombs: Bomb[];
  next: number;
  phase: RunPhase;
  bomberId: number;
  escortIds: number[];
  route: RouteCtrl;
  ctrl: SkyCtrl;
  /** Bay doors 0 shut … 1 open (animated), target. */
  bay: number;
  bayWant: number;
  /** Run clock (game s since the call); first / last release; impacts so far + their along-line positions. */
  t: number;
  tFirstRel: number;
  tLastRel: number;
  /** Predicted (then measured) first / last impact times (run clock). */
  tFirstImpact: number;
  tLastImpact: number;
  impacts: number;
  along: number[];
  /** Live along-line position of the bomber (m from A, < 0 before A); where it appeared. */
  bomberAlong: number;
  spawnS: number;
  incendiary: boolean;
  def: WeaponDef;
  /** Shot down; the full-bay crash went off; bombs left at the hit. */
  hit: boolean;
  crashed: boolean;
  leftAtHit: number;
  hitT: number;
  close: boolean;
  /** Ended (cancel / done): the manager drops it. */
  over: boolean;
}

interface Pending {
  t: number;
  ax: number;
  az: number;
}

const _p = new THREE.Vector3();
const _v = new THREE.Vector3();
const _d = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler(0, 0, 0, 'YXZ');
const _me = new THREE.Vector3();
const _rt: RAPIER_T.Vector = { x: 0, y: 0, z: 0 };

/** X01's dropped-projectile integrator (60 Hz: v += g dt; v *= 1 − drag dt; p += v dt) from h m up, v m/s level. */
export function simFall(h: number, v: number, drag: number, vy0 = -1): { tf: number; xf: number } {
  const dt = 1 / 60;
  const g = CONFIG.physics.gravity;
  let y = 0, x = 0, vx = v, vy = vy0, t = 0;
  const k = Math.max(0, 1 - drag * dt);
  while (y > -h && t < 120) {
    vy += g * dt;
    vx *= k;
    vy *= k;
    y += vy * dt;
    x += vx * dt;
    t += dt;
  }
  return { tf: t, xf: x };
}

export class BomberRuns {
  clock = 0;
  readonly runs: BomberRunState[] = [];
  private seq = 0;
  last: BomberRunState | null = null;
  /** Bombs dropped since boot, runs called, full-bay crashes (agent state). */
  dropped = 0;
  called = 0;
  bayCrashes = 0;
  private pending: Pending[] = [];
  private offs: (() => void)[] = [];
  /** The dud landed (Dud.ts places it): ABSOLUTE point + the run's direction. */
  onDud: ((ax: number, ay: number, az: number, dx: number, dz: number, run: BomberRunState | null) => void) | null = null;
  /** A run event for the camera: 'start' | 'release' | 'impact' | 'crash' | 'end'. */
  onEvent: ((kind: 'start' | 'release' | 'impact' | 'crash' | 'end', r: BomberRunState) => void) | null = null;

  constructor(private ctx: GameContext, private sound: StrikeSound, private danger: DangerFlash) {}

  init(): void {
    const w = this.ctx.weapons as Weapons | undefined;
    for (const d of [BOMB250, BOMB_INC, BOMB_DUD, BAY_BLAST]) w?.registerWeapon(d);
    this.offs.push(this.ctx.events.on('weaponHit', (e) => this.onHit(e.weapon, e.position)));
  }

  dispose(): void {
    for (const o of this.offs) o();
    this.offs.length = 0;
    this.cancel();
    this.pending.length = 0;
  }

  get active(): number {
    return this.runs.length;
  }

  // ───────────────────────────── calling a run ─────────────────────────────
  call(o: RunOpts): string {
    const { ctx } = this;
    const R = BCFG.run;
    const sky = ctx.skyTraffic;
    if (!ctx.weapons) return 'error: the weapon system is off (the bombs are X01 projectiles)';
    if (this.runs.length >= R.maxActive) return `error: ${R.maxActive} bomber runs are already in the air (bomber cancel)`;
    let dx = o.bx - o.ax, dz = o.bz - o.az;
    let len = len2(dx, dz);
    if (len < 1) return 'error: the line needs two different points';
    dx /= len;
    dz /= len;
    len = THREE.MathUtils.clamp(len, R.minLength, R.maxLength);
    const bx = o.ax + dx * len, bz = o.az + dz * len;
    const rx = -dz, rz = dx;
    const v = R.speed;
    const low = (ctx.quality.level as string) === 'low';
    // height: over the highest natural ground along the line and preCheck m before it (+ the sea)
    let hi = CONFIG.world.waterLevel;
    for (let k = 0; k <= 32; k++) {
      const s = -R.preCheck + ((len + R.preCheck) * k) / 32;
      hi = Math.max(hi, naturalHeightAbs(o.ax + dx * s, o.az + dz * s));
    }
    const off = ctx.origin.offset;
    // exact heights at both ends (the city's flat zones, roofs aside)
    hi = Math.max(hi, surfaceAt(ctx, o.ax - off.x, o.az - off.z), surfaceAt(ctx, bx - off.x, bz - off.z));
    const alt = hi + (o.alt === 'low' ? R.altLow : o.alt === 'high' ? R.altHigh : R.alt);
    // bombs: n = L / spacing (≤ max), evenly from A to B
    const spacing = low ? R.lowSpacing : R.spacing;
    const n = THREE.MathUtils.clamp(Math.round(len / spacing) + 1, 4, low ? R.lowMaxBombs : R.maxBombs);
    const def = o.incendiary ? BOMB_INC : BOMB250;
    const drag = def.projectile.drag ?? 0;
    const bombs: Bomb[] = [];
    // fall cache by 25 m height buckets (cities are flat: one or two sims)
    const cache = new Map<number, { tf: number; xf: number }>();
    for (let k = 0; k < n; k++) {
      const s = (len * k) / (n - 1);
      const ax = o.ax + dx * s, az = o.az + dz * s;
      const gy = surfaceAt(ctx, ax - off.x, az - off.z);
      const h = Math.max(20, alt - 4 - gy);
      const key = Math.round(h / 5);
      let f = cache.get(key);
      if (!f) cache.set(key, (f = simFall(key * 5, v, drag)));
      bombs.push({ s, ax, az, gy, tf: f.tf, xf: f.xf, rel: s - f.xf, dud: false });
    }
    if (R.dud && n >= 4) bombs[n - 1].dud = true;
    const rel0 = bombs[0].rel;
    const relN = bombs[n - 1].rel;
    const spawnS = rel0 - R.spawnDist;
    // the route: spawn → release start → release end → B + exitDist, banking away 25° off the line at the end
    const exS = len + R.exitDist;
    const turnOff = 0.45;
    const route = new RouteCtrl(
      ctx,
      [
        { ax: o.ax + dx * spawnS, az: o.az + dz * spawnS, alt },
        { ax: o.ax + dx * (rel0 - 200), az: o.az + dz * (rel0 - 200), alt },
        { ax: o.ax + dx * (relN + 600), az: o.az + dz * (relN + 600), alt },
        { ax: o.ax + dx * exS * Math.cos(turnOff) + rx * exS * Math.sin(turnOff), az: o.az + dz * exS * Math.cos(turnOff) + rz * exS * Math.sin(turnOff), alt: alt + R.climbOut },
      ],
      v,
      3,
      8,
    );
    const run: BomberRunState = {
      id: ++this.seq, name: o.name, ax: o.ax, az: o.az, bx, bz, dx, dz, rx, rz, len, alt, v, hi, bombs, next: 0, phase: 'inbound',
      bomberId: -1, escortIds: [], route, ctrl: null as unknown as SkyCtrl, bay: 0, bayWant: 0,
      t: 0, tFirstRel: (rel0 - spawnS) / v, tLastRel: (relN - spawnS) / v, tFirstImpact: 0, tLastImpact: 0, impacts: 0, along: [],
      bomberAlong: spawnS, spawnS, incendiary: !!o.incendiary, def, hit: false, crashed: false, leftAtHit: 0, hitT: 0, close: false, over: false,
    };
    run.tFirstImpact = run.tFirstRel + bombs[0].tf;
    run.tLastImpact = run.tLastRel + bombs[n - 1].tf;
    run.ctrl = (p, b, dt) => this.fly(run, p, b, dt);
    this.runs.push(run);
    this.last = run;
    this.called++;
    this.spawn(run, o.escort !== false && R.escorts && !low);
    // DANGER CLOSE: any impact within 60 m of you
    if (playerAt(ctx, _me)) {
      for (const b of bombs) {
        if (len2(b.ax - off.x - _me.x, b.az - off.z - _me.z) < R.dangerClose) {
          run.close = true;
          break;
        }
      }
      if (run.close) this.danger.flash();
    }
    this.onEvent?.('start', run);
    const hdg = Math.round(((Math.atan2(dx, -dz) * 180) / Math.PI + 360) % 360);
    ctx.events.emit('toast', { text: `✈ Stormcrow B-12 inbound · ${n} bombs on ${o.name}${run.close ? ' · ⚠ DANGER CLOSE' : ''}`, ms: 2600 });
    ctx.events.emit('bomber.run', { phase: 'start', id: run.id, name: run.name, bombs: n });
    return `✈ bomber run on ${o.name}: Stormcrow B-12${sky ? '' : ' (no sky traffic: an unseen bomber)'} at ${Math.round(alt - hi)} m over the ground, ${Math.round(v * 3.6)} km/h, heading ${hdg}°, ${n} bombs walking ${Math.round(len)} m (every ${Math.round(len / (n - 1))} m)${run.def === BOMB_INC ? ', incendiary' : ''} · bay opens in ≈ ${Math.max(0, Math.round(run.tFirstRel - BCFG.run.bayOpenDist / v))} s, first impact in ≈ ${Math.round(run.tFirstImpact)} s, last in ≈ ${Math.round(run.tLastImpact)} s · the last bomb is a dud (${R.dudFuseS} s)${run.close ? ' · DANGER CLOSE' : ''}`;
  }

  /** Stop the releases still to come (bombs already falling land; the bomber flies on). `remove` (despawn / world
   * clean-up): the run's bomber + escorts leave the sky at once instead of flying away. */
  cancel(remove = false): number {
    const n = this.runs.length;
    for (const r of this.runs) this.end(r, true, remove);
    this.runs.length = 0;
    this.last = null;
    return n;
  }

  /** End one run (the spawnable's despawn): its planes go at once. */
  cancelRun(r: BomberRunState): void {
    const i = this.runs.indexOf(r);
    if (i >= 0) this.runs.splice(i, 1);
    if (this.last === r) this.last = this.runs[this.runs.length - 1] ?? null;
    this.end(r, true, true);
    // ended earlier (done / called off): its planes may still be flying away pinned → take them out too
    this.removePlanes(r);
  }

  /** The bomber + escorts: one adopt per ctx.tasks slice (no hitch). */
  private spawn(r: BomberRunState, escorts: boolean): void {
    const sky = this.ctx.skyTraffic;
    if (!sky) return;
    const R = BCFG.run;
    const jobs: (() => void)[] = [];
    jobs.push(() => {
      // called off / despawned before this slice ran: never adopt a controlled, pinned bomber nobody releases
      if (r.over) return;
      const off = this.ctx.origin.offset;
      // where the route says it is now (it may have been queued a frame or two)
      const s = r.spawnS + r.v * r.t;
      _p.set(r.ax + r.dx * s - off.x, r.alt, r.az + r.dz * s - off.z);
      _v.set(r.dx * r.v, 0, r.dz * r.v);
      _e.set(0, Math.atan2(r.dx, r.dz), 0);
      _q.setFromEuler(_e);
      try {
        r.bomberId = sky.adopt({ type: 'bomber', pos: _p, quat: _q, vel: _v });
      } catch (err) {
        console.error('[bomber] adopt failed', err);
        r.bomberId = -1;
      }
      if (r.bomberId >= 0) {
        sky.pin(r.bomberId, 60);
        if (!sky.control(r.bomberId, r.ctrl)) r.bomberId = -1;
        const sp = sky.byId(r.bomberId);
        if (sp) {
          sp.name = `Stormcrow B-12 · run on ${r.name}`;
          sp.yaw = Math.atan2(r.dx, r.dz);
          sp.speed = r.v;
        }
      }
    });
    if (escorts) {
      for (const side of [1, -1]) {
        jobs.push(() => {
          if (r.over || r.bomberId < 0) return;
          const lead = sky.byId(r.bomberId);
          if (!lead) return;
          const fx = Math.sin(lead.yaw), fz = Math.cos(lead.yaw);
          const rx = -Math.cos(lead.yaw), rz = Math.sin(lead.yaw);
          _p.set(lead.pos.x + rx * R.escortSide * side - fx * R.escortBack, lead.pos.y + R.escortUp, lead.pos.z + rz * R.escortSide * side - fz * R.escortBack);
          _v.copy(lead.vel);
          _e.set(0, lead.yaw, 0);
          _q.setFromEuler(_e);
          let id = -1;
          try {
            id = sky.adopt({ type: 'viper', pos: _p, quat: _q, vel: _v });
          } catch {
            id = -1;
          }
          if (id < 0) return;
          sky.pin(id, 60);
          const bid = r.bomberId;
          const f = new SlotFollower(() => sky.byId(bid), R.escortSide * side, R.escortUp, R.escortBack);
          sky.control(id, f.fn);
          r.escortIds.push(id);
          const sp = sky.byId(id);
          if (sp) sp.name = `Viper escort · ${side > 0 ? 'right' : 'left'} wing`;
        });
      }
    }
    let k = 0;
    this.ctx.tasks.enqueue('bomber', () => {
      if (r.over) return true;
      jobs[k++]?.();
      return k >= jobs.length;
    });
  }

  /** Every fixed step of the bomber: the route, the bay doors, the releases (exact, at the bomb's along point). */
  private fly(r: BomberRunState, p: SkyPlane, b: RAPIER_T.RigidBody, dt: number): void {
    r.route.fn(p, b, dt);
    const off = this.ctx.origin.offset;
    const tr = b.translation(_rt);
    const along = (tr.x + off.x - r.ax) * r.dx + (tr.z + off.z - r.az) * r.dz;
    this.releaseStep(r, along, tr.x, tr.y, tr.z, b, dt);
    p.tracked.bayOpen = r.bay;
    try {
      p.visual.setControls({ aileron: 0, elevator: r.route.altAdd > 0 ? 0.3 : 0, rudder: 0, flaps: 0, gear: 0, bay: r.bay });
    } catch {
      /* disposed */
    }
  }

  /** No sky traffic (or the adopt failed): an unseen bomber flies the line analytically, the bombs still fall. */
  private ghost(r: BomberRunState, dt: number): void {
    const off = this.ctx.origin.offset;
    const along = r.bomberAlong + r.v * dt;
    this.releaseStep(r, along, r.ax + r.dx * along - off.x, r.alt, r.az + r.dz * along - off.z, null, dt);
  }

  /** The bay doors and the releases at the bomber's along-line position (LOCAL x, y, z of it). */
  private releaseStep(r: BomberRunState, along: number, lx: number, ly: number, lz: number, b: RAPIER_T.RigidBody | null, dt: number): void {
    const off = this.ctx.origin.offset;
    r.bomberAlong = along;
    const R = BCFG.run;
    const n = r.bombs.length;
    // bay: open bayOpenDist before the first release, shut after the last
    const first = r.bombs[0].rel;
    r.bayWant = r.next >= n ? 0 : along > first - R.bayOpenDist ? 1 : 0;
    const doorS = Math.max(0.1, CONFIG.planes.bomber.bay.doorS);
    r.bay = THREE.MathUtils.clamp(r.bay + Math.sign(r.bayWant - r.bay) * (dt / doorS), 0, 1);
    if (r.phase === 'inbound' && r.bayWant > 0) this.setPhase(r, 'bay');
    // releases (a door still opening holds them: never through closed doors)
    const w = this.ctx.weapons as Weapons | undefined;
    while (r.next < n && along >= r.bombs[r.next].rel && r.bay > 0.6) {
      const bomb = r.bombs[r.next++];
      if (r.phase !== 'release') {
        this.setPhase(r, 'release');
        r.tFirstRel = r.t;
        this.onEvent?.('release', r);
      }
      if (!w) continue;
      // exactly at its release point (the step overshoots by up to v·dt): back along the line, under the bay
      const back = along - bomb.rel;
      _p.set(lx - r.dx * back, ly - 4.5, lz - r.dz * back);
      _d.set(0, -1, 0);
      _v.set(r.dx * r.v, 0, r.dz * r.v);
      w.spawnProjectile({ weapon: bomb.dud ? BOMB_DUD : r.def, position: _p, dir: _d, inherit: _v, speed: 1, exclude: b ?? undefined });
      this.dropped++;
      if (r.next % 5 === 1) {
        _p.set(bomb.ax - off.x, bomb.gy, bomb.az - off.z);
        this.sound.whistle(_p, bomb.tf);
      }
      if (r.next >= n) {
        r.tLastRel = r.t;
        this.setPhase(r, 'exit');
        // climb out, bank away
        r.route.altAdd = R.climbOut;
      }
    }
  }

  private setPhase(r: BomberRunState, ph: RunPhase): void {
    if (r.phase === ph) return;
    r.phase = ph;
    this.ctx.events.emit('bomber.run', { phase: ph, id: r.id, name: r.name, bombs: r.bombs.length - r.next });
  }

  /** Hand the planes back to the sky (they climb on and get recycled far away). */
  private end(r: BomberRunState, cancelled: boolean, remove = false): void {
    if (r.over) return;
    r.over = true;
    const sky = this.ctx.skyTraffic;
    if (remove) this.removePlanes(r);
    const all = r.bomberId >= 0 ? [r.bomberId, ...r.escortIds] : r.escortIds;
    for (const id of all) {
      const sp = sky?.byId(id);
      if (sp && !sp.hit && sp.ctrl) {
        // leave it flying away, climbing (AirTraffic's free cruise holds p.alt)
        sp.alt = sp.pos.y + BCFG.run.climbOut;
        sky?.control(id, null);
      }
      sky?.pin(id, 20);
    }
    if (r.phase !== 'done') {
      r.phase = 'done';
      this.ctx.events.emit('bomber.run', { phase: 'done', id: r.id, name: r.name, bombs: r.bombs.length - r.next });
    }
    this.onEvent?.('end', r);
    if (cancelled && !remove) this.ctx.events.emit('toast', { text: `✈ Bomber run on ${r.name} called off`, ms: 1400 });
  }

  /** Take the run's bomber + escorts out of the sky outright (visual, body, colliders: SkyFlights.remove). */
  private removePlanes(r: BomberRunState): void {
    const sky = this.ctx.skyTraffic;
    if (sky) {
      if (r.bomberId >= 0) {
        sky.control(r.bomberId, null);
        sky.remove(r.bomberId);
      }
      for (const id of r.escortIds) {
        sky.control(id, null);
        sky.remove(id);
      }
    }
    r.bomberId = -1;
    r.escortIds.length = 0;
  }

  update(dt: number): void {
    this.clock += dt;
    // full-bay crash rings
    for (let i = this.pending.length - 1; i >= 0; i--) {
      const q = this.pending[i];
      if (q.t > this.clock) continue;
      this.pending.splice(i, 1);
      this.secondary(q.ax, q.az);
    }
    if (!this.runs.length) return;
    const sky = this.ctx.skyTraffic;
    for (let k = this.runs.length - 1; k >= 0; k--) {
      const r = this.runs[k];
      r.t += dt;
      const sp = r.bomberId >= 0 ? sky?.byId(r.bomberId) ?? null : null;
      // no bomber (no sky traffic / the adopt failed / the spawn slice hasn't run for 1 s): unseen, analytic
      if (r.bomberId < 0 && !r.hit && (!sky || r.t > 1)) this.ghost(r, dt);
      // shot down mid-run (bombs left): the bay goes with it where it comes down
      if (!r.hit && r.bomberId >= 0 && (!sp || sp.hit || sp.gone)) {
        r.hit = true;
        r.hitT = r.t;
        r.leftAtHit = r.bombs.length - r.next;
        r.next = r.bombs.length;
        if (r.leftAtHit > 0) this.ctx.events.emit('toast', { text: `🎯 Stormcrow hit · ${r.leftAtHit} bombs still in the bay`, ms: 2000 });
      }
      if (r.hit && !r.crashed && r.leftAtHit > 0) this.watchCrash(r, sp);
      // the run ends: bombs down (+ dud time) and the bomber well past B, or 50 s after a hit
      const R = BCFG.run;
      const doneDrop = r.next >= r.bombs.length && r.t > r.tLastRel + (r.bombs[r.bombs.length - 1].tf + 2) + (R.dud ? R.dudFuseS + 2 : 0);
      if ((doneDrop && (r.hit || r.bomberAlong > r.len + 3000)) || r.t > r.tLastImpact + 90 || (r.hit && (r.crashed || r.leftAtHit === 0) && r.t > r.hitT + 12)) {
        this.end(r, false);
        this.runs.splice(k, 1);
        if (this.last === r) this.last = null;
      }
    }
  }

  /** The hit bomber's wreck: when it reaches the ground, every bomb left goes off. */
  private watchCrash(r: BomberRunState, sp: SkyPlane | null): void {
    const off = this.ctx.origin.offset;
    let x: number, y: number, z: number;
    if (sp) {
      x = sp.pos.x;
      y = sp.pos.y;
      z = sp.pos.z;
      const gy = surfaceAt(this.ctx, x, z);
      if (!sp.down && !sp.gone && y > gy + 14 && r.t < r.hitT + 60) return;
      y = Math.max(y, gy + 1);
    } else {
      // gone entirely (despawned): where it would have come down
      const s = r.bomberAlong;
      x = r.ax + r.dx * s - off.x;
      z = r.az + r.dz * s - off.z;
      y = surfaceAt(this.ctx, x, z) + 1;
    }
    r.crashed = true;
    this.fullBay(r, x, y, z);
  }

  /** FULL BAY: a fireball 2× the bomber's explosionRadius + one ring of secondaries per `perRing` bombs left. */
  private fullBay(r: BomberRunState, x: number, y: number, z: number): void {
    const { ctx } = this;
    const R = BCFG.run;
    const left = r.leftAtHit;
    const o = ctx.origin.offset;
    this.bayCrashes++;
    _p.set(x, y, z);
    const big = CONFIG.planes.bomber.explosionRadius * R.crashFireball;
    const blast = ctx.fx.blast;
    if (typeof blast === 'function') {
      blast.call(ctx.fx, { position: _p, radius: big, tier: 'huge', fireball: big * 0.42, impulse: 45, dp: BAY_BLAST.hit.dp, damage: true, source: 'bomber.bay' });
    } else {
      (ctx.weapons as Weapons | undefined)?.damage({ position: _p, radius: big, impulse: BAY_BLAST.hit.impulse, kind: 'explosion', source: 'bomber.bay' }, BAY_BLAST);
    }
    ctx.fx.explosionEx?.({ position: _p, radius: big * 0.5, kind: 'plane', light: true });
    const cam = ctx.engine.camera.position;
    if (len3(cam.x - x, cam.y - y, cam.z - z) < 2500) ctx.game.slowMo(0.35, 1.3);
    this.sound.rumble(_p, 3.5);
    // rings: ring i (1..) at 28·i m, 5 + 2i blasts, i·ringGap s later
    const rings = Math.max(1, Math.ceil(left / Math.max(1, R.perRing)));
    let total = 0;
    for (let i = 1; i <= rings; i++) {
      const rad = 28 * i;
      const m = 5 + 2 * i;
      for (let j = 0; j < m; j++) {
        const a = (j / m) * Math.PI * 2 + i * 0.7;
        this.pending.push({ t: this.clock + i * R.ringGap + j * 0.02, ax: x + o.x + Math.cos(a) * rad, az: z + o.z + Math.sin(a) * rad });
        total++;
      }
    }
    ctx.events.emit('toast', { text: `☢ FULL BAY · ${left} bombs went up with the Stormcrow · ${rings} rings`, ms: 2600 });
    ctx.events.emit('bomber.run', { phase: 'crash', id: r.id, name: r.name, bombs: left });
    this.lastCrash = { bombs: left, rings, blasts: total + 1 };
    this.onEvent?.('crash', r);
  }

  /** The last full-bay crash: bombs left, rings, blasts (1 + ring blasts). */
  lastCrash: { bombs: number; rings: number; blasts: number } | null = null;

  private secondary(ax: number, az: number): void {
    const o = this.ctx.origin.offset;
    const x = ax - o.x, z = az - o.z;
    _p.set(x, surfaceAt(this.ctx, x, z) + 0.5, z);
    this.inSecondary = true;
    try {
      (this.ctx.weapons as Weapons | undefined)?.damage({ position: _p, radius: BOMB250.hit.radius, impulse: BOMB250.hit.impulse, kind: 'explosion', source: 'bomber.bay' }, BOMB250);
    } finally {
      this.inSecondary = false;
    }
  }

  /** A full-bay ring blast is going off (its weaponHit is not a run impact). */
  private inSecondary = false;

  private onHit(weapon: string, pos: THREE.Vector3): void {
    if (this.inSecondary || (weapon !== BOMB250.id && weapon !== BOMB_INC.id && weapon !== BOMB_DUD.id)) return;
    const off = this.ctx.origin.offset;
    // the run whose line this landed on
    let r: BomberRunState | null = null;
    let best = 400;
    for (const q of this.runs) {
      const rx = pos.x + off.x - q.ax, rz = pos.z + off.z - q.az;
      const along = rx * q.dx + rz * q.dz;
      const cross = Math.abs(rx * q.rx + rz * q.rz);
      if (along > -400 && along < q.len + 400 && cross < best) {
        best = cross;
        r = q;
      }
    }
    if (r) {
      if (r.impacts === 0) r.tFirstImpact = r.t;
      r.impacts++;
      r.tLastImpact = Math.max(r.tLastImpact, r.t);
      if (r.along.length < 64) r.along.push(Math.round((pos.x + off.x - r.ax) * r.dx + (pos.z + off.z - r.az) * r.dz));
      this.onEvent?.('impact', r);
      if (r.incendiary && weapon === BOMB_INC.id) {
        const fire = (this.ctx as unknown as { fire?: { ignite?: (p: THREE.Vector3, rad: number, i?: number) => void } }).fire;
        fire?.ignite?.(pos, BCFG.run.fireR, 0.6);
      }
    }
    if (weapon === BOMB_DUD.id) this.onDud?.(pos.x + off.x, pos.y, pos.z + off.z, r?.dx ?? 0, r?.dz ?? 1, r);
    if (playerAt(this.ctx, _me) && len3(_me.x - pos.x, _me.y - pos.y, _me.z - pos.z) < BCFG.run.dangerClose) this.danger.flash(0.8);
  }

  /** The bomber of a run (LOCAL live pose via SkyPlane.pos), or null. */
  bomber(r: BomberRunState): SkyPlane | null {
    if (r.bomberId < 0) return null;
    const sp = this.ctx.skyTraffic?.byId(r.bomberId) ?? null;
    return sp && !sp.gone ? sp : null;
  }

  /** LOCAL point of the line at along-position s (y = the surface there, exact near you). */
  linePoint(r: BomberRunState, s: number, out: THREE.Vector3): THREE.Vector3 {
    const off = this.ctx.origin.offset;
    out.set(r.ax + r.dx * s - off.x, 0, r.az + r.dz * s - off.z);
    out.y = surfaceAt(this.ctx, out.x, out.z);
    return out;
  }

  /** The next bomb to land (its along-line position), or −1 when all are down. */
  walkAlong(r: BomberRunState): number {
    if (r.impacts >= r.bombs.length) return -1;
    return r.bombs[Math.min(r.impacts, r.bombs.length - 1)].s;
  }

  info(): { runs: number; bombsLeft: number; phase: RunPhase | null } {
    let left = 0;
    for (const r of this.runs) left += r.bombs.length - r.next;
    return { runs: this.runs.length, bombsLeft: left, phase: this.last?.phase ?? null };
  }
}

declare module '../../core/events' {
  interface GameEvents {
    /** P06: a bomber run changed phase (start · bay · release · exit · crash · done); bombs = still in the bay. */
    'bomber.run': { phase: RunPhase | 'start' | 'crash' | 'dud'; id: number; name: string; bombs: number };
  }
}
