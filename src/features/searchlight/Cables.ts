import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import type { SkyPlane } from '../../missiles/AirTraffic';
import type { PlaneSystem } from '../../plane/PlaneSystem';
import type { PlaneVisual } from '../../plane/types';
import { ST_UP, type Balloons } from './Balloons';
import { SCFG } from './config';
import type { Raid } from './Raid';

/**
 * T7-N09 · CABLE STRIKES (20 Hz). Every real plane near the curtain (P04 sky planes, the stream's real bombers, P08
 * dogfighters, your plane) is tested against each cable: the cable point at the plane's height goes into the plane's
 * own frame now and one tick ago (same attitude, pos − vel·dt); when it passes the wing's line inside the half-span
 * → a WING CUT at that span station: your plane → `breakWing(side, inboard of 60 % ? 'half' : 'far')`, a sky plane →
 * the wing joint just inboard of the cut breaks (+ markHit: it falls). A spark line runs along the leading edge,
 * the steel twangs, slow-mo when it is you (or within 800 m), and the cable drags its balloon after the plane.
 * Helicopters lose their main rotor (the cable snaps too). The hero snaps cables (he wins). 40 cables × ≤ 20 planes
 * at 20 Hz: brute force with a cheap xz reject (no grid needed at this count).
 */
interface WingInfo {
  half: number;
  z: number;
  y: number;
}

const wingCache = new WeakMap<PlaneVisual, WingInfo>();
function wingOf(v: PlaneVisual): WingInfo {
  let w = wingCache.get(v);
  if (w) return w;
  let z = 0, y = 0, n = 0;
  for (const p of v.parts) {
    if (p.kind !== 'wing') continue;
    z += p.com.z;
    y += p.com.y;
    n++;
  }
  w = { half: Math.max(3, v.dims.span * 0.5), z: n ? z / n : 0, y: n ? y / n : 0 };
  wingCache.set(v, w);
  return w;
}

const _c = new THREE.Vector3();
const _l = new THREE.Vector3();
const _lp = new THREE.Vector3();
const _iq = new THREE.Quaternion();
const _w = new THREE.Vector3();
const _v = new THREE.Vector3();
const _n = new THREE.Vector3(0, 1, 0);
/** The P05 helicopter fields we read (duck-typed). */
interface HeliLike {
  id: number;
  pilot: string;
  crashed: boolean;
  disposed: boolean;
  lostBlades: boolean;
  body: unknown;
  pos: THREE.Vector3;
  vel: THREE.Vector3;
  spec?: { rotorD?: number };
}
/** The T7-N03 swarm fields we read (duck-typed, src/features/hivemind/Swarm.ts). */
interface SwarmLike {
  n: number;
  team: number;
  live: number;
  centroid: THREE.Vector3;
  st: Uint8Array;
  px: Float32Array;
  py: Float32Array;
  pz: Float32Array;
}
const HO = { position: new THREE.Vector3(), velocity: new THREE.Vector3(), yaw: 0, pitch: 0, agl: 0, grounded: true };

/** A spark line streaking along a leading edge (LOCAL start, unit dir, length, age). */
interface Spark {
  x: number;
  y: number;
  z: number;
  dx: number;
  dy: number;
  dz: number;
  len: number;
  t: number;
}

export class Cables {
  private tick = 0;
  private sparks: Spark[] = [];
  private t = 0;
  heliCuts = 0;
  snaps = 0;

  constructor(private ctx: GameContext, private B: Balloons, private raid: Raid) {}

  update(dt: number): void {
    this.t += dt;
    if ((this.tick -= dt) > 0) return;
    const step = 0.05;
    this.tick = step;
    const B = this.B;
    let up = 0;
    for (let i = 0; i < B.n; i++) if (B.st[i] === ST_UP) up++;
    if (!up) return;
    const ctx = this.ctx;
    const st = ctx.skyTraffic;
    if (st) {
      const all = st.all();
      for (let k = 0; k < all.length; k++) {
        const p = all[k];
        if (p.gone || p.hit || !p.tracked.body) continue;
        this.testPlane(p.visual, p.pos, p.visual.root.quaternion, p.vel, step, p);
      }
    }
    const mode = ctx.game.mode as string;
    if (mode === 'plane' && ctx.planes.active && !ctx.planes.crashed && ctx.planes.visual) {
      const s = ctx.planes.state;
      if (!s.onGround) this.testPlane(ctx.planes.visual, s.position, s.quaternion, s.velocity, step, null);
    } else if (mode === 'hero') this.testHero();
    this.testHelis();
    this.testHive();
  }

  private testPlane(vis: PlaneVisual, pos: THREE.Vector3, q: THREE.Quaternion, vel: THREE.Vector3, step: number, sky: SkyPlane | null): void {
    const B = this.B;
    const W = wingOf(vis);
    const reach = W.half + vel.length() * step + 30;
    _iq.copy(q).invert();
    for (let i = 0; i < B.n; i++) {
      if (B.st[i] !== ST_UP) continue;
      // cheap xz reject against the cable's footprint (winch → balloon)
      const mx = (B.wx[i] + B.bx[i]) * 0.5, mz = (B.wz[i] + B.bz[i]) * 0.5;
      const hx = Math.abs(B.bx[i] - B.wx[i]) * 0.5 + 60, hz = Math.abs(B.bz[i] - B.wz[i]) * 0.5 + 60;
      if (Math.abs(pos.x - mx) > hx + reach || Math.abs(pos.z - mz) > hz + reach) continue;
      if (!B.cableAt(i, pos.y, _c)) continue;
      _l.subVectors(_c, pos).applyQuaternion(_iq);
      _lp.set(_c.x - (pos.x - vel.x * step), _c.y - (pos.y - vel.y * step), _c.z - (pos.z - vel.z * step)).applyQuaternion(_iq);
      // ahead of the wing line before, at / behind it now
      if (!(_lp.z > W.z && _l.z <= W.z)) continue;
      const f = (_lp.z - W.z) / Math.max(1e-4, _lp.z - _l.z);
      const xc = _lp.x + (_l.x - _lp.x) * f;
      const yc = _lp.y + (_l.y - _lp.y) * f;
      if (Math.abs(xc) > W.half || Math.abs(yc - W.y) > 6) continue;
      this.cut(vis, pos, q, vel, sky, i, xc, W);
      return; // one cut per plane per tick
    }
  }

  private cut(vis: PlaneVisual, pos: THREE.Vector3, q: THREE.Quaternion, vel: THREE.Vector3, sky: SkyPlane | null, i: number, xc: number, W: WingInfo): void {
    const ctx = this.ctx;
    const B = this.B;
    const side: 'L' | 'R' = xc > 0 ? 'L' : 'R';
    const station = Math.abs(xc) / W.half;
    // world point of the cut + the spark line toward the tip
    _w.set(xc, W.y, W.z + 0.6).applyQuaternion(q).add(pos);
    _v.set(Math.sign(xc) || 1, 0, 0).applyQuaternion(q);
    const toTip = Math.max(1, W.half - Math.abs(xc));
    this.sparks.push({ x: _w.x, y: _w.y, z: _w.z, dx: _v.x, dy: _v.y, dz: _v.z, len: toTip, t: 0 });
    if (this.sparks.length > 12) this.sparks.shift();
    ctx.fx.sparks(_w, _n, 2.2);
    ctx.fx.debrisBurst?.({ position: _w, velocity: vel, count: 14, size: 0.5, kind: 'metal' });
    const cam = ctx.engine.camera.position;
    const dc = _w.distanceTo(cam);
    this.raid.sound.twang(dc);
    const player = !sky;
    if (player || dc < SCFG.cutSlowR) ctx.game.slowMo(SCFG.cutSlow, SCFG.cutSlowS);
    if (sky) {
      const joints = vis.joints;
      let best: string | null = null, bx = -1, root: string | null = null, rx = Infinity;
      for (const j of joints) {
        const wingA = j.a.startsWith(`wing${side}`), wingB = j.b.startsWith(`wing${side}`);
        if (!wingA && !wingB) continue;
        if (sky.tracked.brokenJoints.has(j.id)) continue;
        const ax = Math.abs(j.position.x);
        if (ax <= Math.abs(xc) && ax > bx) {
          bx = ax;
          best = j.id;
        }
        if (ax < rx) {
          rx = ax;
          root = j.id;
        }
      }
      const id = best ?? root;
      ctx.skyTraffic?.markHit(sky);
      if (id) {
        try {
          ctx.breakup.breakJoints(sky.tracked, [id], { center: _w.clone(), energy: 300, kind: 'impact' });
        } catch {
          /* already in pieces */
        }
      }
      B.take(i, sky.id);
    } else {
      const P = ctx.planes as unknown as PlaneSystem;
      try {
        P.breakWing(side, station < 0.6 ? 'half' : 'far');
      } catch {
        /* no wing */
      }
      B.take(i, -1);
      ctx.events.emit('toast', { text: `✂ BALLOON CABLE · ${side === 'L' ? 'left' : 'right'} wing cut at ${Math.round(station * 100)} % span`, ms: 2400 });
      ctx.events.emit('vibrate', { pattern: [90, 40, 160] });
      ctx.cameraRig.shake(0.7, 0.6);
    }
    ctx.events.emit('searchlight.cut', { position: _w, player, what: 'wing' });
  }

  /** N09-b · every helicopter (yours and the AI's): a cable inside the rotor disc takes the rotor (and snaps). */
  private testHelis(): void {
    const ctx = this.ctx;
    const H = ctx.features.heli as unknown as { helis?: readonly HeliLike[]; damageHeli(part: string, amount: number, id?: number): boolean } | undefined;
    const hl = H?.helis;
    if (!H || !hl?.length) return;
    const B = this.B;
    const cam = ctx.engine.camera.position;
    for (let k = 0; k < hl.length; k++) {
      const h = hl[k];
      if (h.crashed || h.disposed || h.lostBlades || !h.body) continue;
      const R = Math.max(4, (h.spec?.rotorD ?? 15) * 0.5);
      const p = h.pos;
      for (let i = 0; i < B.n; i++) {
        if (B.st[i] !== ST_UP) continue;
        // cheap reject: the cable's footprint
        if (Math.abs(p.x - B.wx[i]) > Math.abs(B.bx[i] - B.wx[i]) + 80 + R || Math.abs(p.z - B.wz[i]) > Math.abs(B.bz[i] - B.wz[i]) + 80 + R) continue;
        if (!B.cableAt(i, p.y + 2, _c)) continue;
        if ((_c.x - p.x) ** 2 + (_c.z - p.z) ** 2 > R * R) continue;
        const player = h.pilot === 'player';
        H.damageHeli('mainRotor', 99999, h.id);
        B.snap(i);
        this.heliCuts++;
        _w.copy(_c);
        ctx.fx.sparks(_w, _n, 2.5);
        ctx.fx.debrisBurst?.({ position: _w, velocity: h.vel, count: 18, size: 0.6, kind: 'metal' });
        const dc = _w.distanceTo(cam);
        this.raid.sound.twang(dc);
        if (player || dc < SCFG.cutSlowR) ctx.game.slowMo(SCFG.cutSlow, SCFG.cutSlowS);
        if (player) ctx.events.emit('toast', { text: '✂ The cable took your rotor', ms: 2200 });
        else if (dc < 2500) ctx.events.emit('toast', { text: '✂ A helicopter flew into a balloon cable · rotor gone', ms: 1800 });
        ctx.events.emit('searchlight.cut', { position: _w, player, what: 'rotor' });
        break; // one cable per heli per tick
      }
    }
  }

  /**
   * N09-b · the Hivemind wins: a flying drone (any swarm, yours or hostile) crossing a cable snaps it (spark, twang,
   * the balloon drifts away). Swarm-level reject by the centroid, then the drones near the curtain only; ≤ 3 snaps
   * per tick.
   */
  private testHive(): void {
    const hive = this.ctx.features.hivemind as unknown as { swarms?: readonly SwarmLike[]; spark?(x: number, y: number, z: number, team: number): void } | undefined;
    const sws = hive?.swarms;
    if (!sws?.length) return;
    const B = this.B;
    const off = this.ctx.origin.offset;
    const cx = this.raid.ax - off.x, cz = this.raid.az - off.z, R = this.raid.R + 400;
    let snapped = 0;
    for (let s = 0; s < sws.length && snapped < 3; s++) {
      const sw = sws[s];
      if (!sw.live) continue;
      const c = sw.centroid;
      if ((c.x - cx) ** 2 + (c.z - cz) ** 2 > (R + 600) ** 2) continue;
      for (let d = 0; d < sw.n && snapped < 3; d++) {
        const st = sw.st[d];
        if (st === 0 || st === 7 || st === 8) continue; // docked / falling / spent
        const x = sw.px[d], y = sw.py[d], z = sw.pz[d];
        if ((x - cx) ** 2 + (z - cz) ** 2 > R * R) continue;
        for (let i = 0; i < B.n; i++) {
          if (B.st[i] !== ST_UP) continue;
          if (Math.abs(x - B.wx[i]) > Math.abs(B.bx[i] - B.wx[i]) + 30 || Math.abs(z - B.wz[i]) > Math.abs(B.bz[i] - B.wz[i]) + 30) continue;
          if (!B.cableAt(i, y, _c)) continue;
          if ((_c.x - x) ** 2 + (_c.z - z) ** 2 > 2.2 * 2.2) continue;
          B.snap(i);
          this.snaps++;
          snapped++;
          this.ctx.fx.sparks(_c, _n, 1.2);
          hive?.spark?.(x, y, z, sw.team);
          this.raid.sound.twang(_c.distanceTo(this.ctx.engine.camera.position));
          this.ctx.events.emit('searchlight.cut', { position: _c, player: sw.team === 0, what: 'snap' });
          if (this.hiveToastT <= this.t) {
            this.hiveToastT = this.t + 3;
            this.ctx.events.emit('toast', { text: '🐝 The swarm snapped a balloon cable · the balloon drifts away', ms: 1600 });
          }
          break;
        }
      }
    }
  }
  private hiveToastT = 0;

  private testHero(): void {
    const ctx = this.ctx;
    const h = ctx.control.handoff(HO);
    if (h.agl < 20) return;
    const B = this.B;
    for (let i = 0; i < B.n; i++) {
      if (B.st[i] !== ST_UP || !B.cableAt(i, h.position.y + 1, _c)) continue;
      if ((_c.x - h.position.x) ** 2 + (_c.z - h.position.z) ** 2 > 16) continue;
      B.snap(i);
      this.snaps++;
      ctx.fx.sparks(_c, _n, 1.5);
      this.raid.sound.twang(10);
      ctx.events.emit('toast', { text: '💪 Snapped a balloon cable · the balloon drifts away', ms: 1600 });
      ctx.events.emit('searchlight.cut', { position: _c, player: true, what: 'snap' });
      return;
    }
  }

  /** X01 render hook: the spark lines along cut leading edges (0.5 s each). */
  render(t: { streak(hx: number, hy: number, hz: number, dx: number, dy: number, dz: number, len: number, width: number, r: number, g: number, b: number): void; sprite(x: number, y: number, z: number, size: number, r: number, g: number, b: number, rot?: number): void }, dt: number): void {
    for (let k = this.sparks.length - 1; k >= 0; k--) {
      const s = this.sparks[k];
      s.t += dt;
      if (s.t > 0.55) {
        this.sparks.splice(k, 1);
        continue;
      }
      const f = Math.min(1, s.t / 0.25);
      const hx = s.x + s.dx * s.len * f, hy = s.y + s.dy * s.len * f, hz = s.z + s.dz * s.len * f;
      const fade = 1 - s.t / 0.55;
      t.streak(hx, hy, hz, s.dx, s.dy, s.dz, Math.max(1, s.len * f), 0.35, 3.4 * fade, 2.6 * fade, 1.4 * fade);
      t.sprite(hx, hy, hz, 1.6 * fade, 3 * fade, 2.4 * fade, 1.2 * fade, s.t * 40);
    }
  }

  shift(dx: number, dz: number): void {
    for (const s of this.sparks) {
      s.x -= dx;
      s.z -= dz;
    }
  }

  /** `raid cut nearest`: the curtain moves into the nearest real plane's path (it meets a cable in ~3 s). */
  cutNearest(): string {
    const ctx = this.ctx;
    const B = this.B;
    if (!B.n) return 'error: no balloons up (raid here; wait for the defences, or raid balloons on)';
    // the plane: yours if you fly one, else the nearest real sky plane to the camera
    let pos: THREE.Vector3 | null = null, vel: THREE.Vector3 | null = null, name = 'you';
    if ((ctx.game.mode as string) === 'plane' && ctx.planes.active && !ctx.planes.state.onGround) {
      pos = ctx.planes.state.position;
      vel = ctx.planes.state.velocity;
    } else {
      const cam = ctx.engine.camera.position;
      let bd = Infinity;
      for (const p of ctx.skyTraffic?.all() ?? []) {
        if (p.gone || p.hit) continue;
        const d = p.pos.distanceToSquared(cam);
        if (d < bd) {
          bd = d;
          pos = p.pos;
          vel = p.vel;
          name = p.name;
        }
      }
    }
    if (!pos || !vel) return 'error: no real plane in the sky near you (plane jumbo here 900, or fly one)';
    // the nearest standing balloon moves its winch 3 s ahead of the plane, its balloon well above it
    let best = -1, bd = Infinity;
    for (let i = 0; i < B.n; i++) {
      if (B.st[i] !== ST_UP) continue;
      const d = (B.wx[i] - pos.x) ** 2 + (B.wz[i] - pos.z) ** 2;
      if (d < bd) {
        bd = d;
        best = i;
      }
    }
    if (best < 0) return 'error: every balloon is down';
    const T = 3;
    // a little off the centre line: the wing (not the nose) meets it
    const sp = Math.max(30, Math.sqrt(vel.x * vel.x + vel.z * vel.z));
    const rx = -vel.z / sp, rz = vel.x / sp;
    const half = 8;
    const x = pos.x + vel.x * T + rx * half, z = pos.z + vel.z * T + rz * half;
    let gy = 0;
    try {
      gy = ctx.world.groundHeightAt(x, z);
    } catch {
      gy = 0;
    }
    if (!Number.isFinite(gy)) gy = 0;
    if (pos.y - gy < 60) return 'error: too low (the curtain starts 60 m up)';
    B.wx[best] = x;
    B.wz[best] = z;
    B.wy[best] = gy;
    B.hT[best] = Math.max(B.hT[best], pos.y - gy + 250);
    B.h[best] = B.hT[best];
    B.bx[best] = x;
    B.bz[best] = z;
    B.by[best] = gy + B.h[best];
    return `✂ ${name} is 3 s from a balloon cable`;
  }

  /** `raid balloon shoot n`: the n balloons nearest the camera burst (falling cables). */
  shoot(n: number): string {
    const B = this.B;
    const cam = this.ctx.engine.camera.position;
    let k = 0;
    for (let c = 0; c < n; c++) {
      let best = -1, bd = Infinity;
      for (let i = 0; i < B.n; i++) {
        if (B.st[i] !== ST_UP) continue;
        const d = (B.bx[i] - cam.x) ** 2 + (B.bz[i] - cam.z) ** 2;
        if (d < bd) {
          bd = d;
          best = i;
        }
      }
      if (best < 0) break;
      B.burst(best, true);
      k++;
    }
    return k ? `🎈 ${k} balloon${k > 1 ? 's' : ''} burst · ${B.ropes.falling} cable${B.ropes.falling === 1 ? '' : 's'} falling` : 'error: no balloons up (raid balloons on)';
  }
}
