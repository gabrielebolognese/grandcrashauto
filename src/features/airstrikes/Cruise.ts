import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { G, groups } from '../../core/Physics';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import { steer, type GuidanceCfg } from '../../missiles/guidance';
import { naturalHeightAbs } from '../../missiles/ground';
import { CONFIG } from '../../config';
import type { FlightStep, TargetSource, WeaponDef, WeaponTarget } from '../weapons/types';
import type { Weapons } from '../weapons/Weapons';
import { mapMarkers } from '../../ui/map/live';
import { ACFG } from './config';
import type { StrikeSound } from './sound';
import { DEG, playerAt, type DangerFlash } from './util';
import { len2, len3 } from '../../core/math';

/**
 * X05 · CRUISE MISSILES: 3 (1–6) come in low from the horizon. Each is an X01 `homing` projectile flown by its own
 * `flight` step: launched 6 km out (15 km `far`) on the bearing with the lowest ground, 270 m/s, hugging the terrain
 * at 50 m (15 m over water; the highest of 3 look-ahead samples at 0.5 / 1 / 2 s + a roof ray near you, climb ≤ 25°),
 * pop-up to 300 m 2 km out, then the dive. 1.5 s apart, aims scattered within 25 m. X01 draws them (cruise model,
 * flame, smoke ribbon) and blows them up (r 20, F01 + D01); a target source makes them lockable (heat 0.8): any blast
 * within its reach or 3 rounds of gunfire through one = it goes off where it is. Anchors ABSOLUTE.
 */

const GUIDE: GuidanceCfg = { terminal: 260, turnRate: 2.2, closeTurn: 4, closeRange: 700, lead: 0, minSpeed: 100 };

interface Missile {
  strike: Strike;
  k: number;
  /** Game-clock launch time. */
  at: number;
  i: number;
  seq: number;
  launched: boolean;
  /** Resolved: hit / shot down / lost. */
  over: boolean;
  /** ABSOLUTE aim x / z, LOCAL y (heights are not shifted). */
  ax: number;
  az: number;
  ay: number;
  /** 0 cruise · 1 pop-up · 2 dive. */
  phase: number;
  hdg: number;
  vy: number;
  want: number;
  sampleT: number;
  rayT: number;
  roof: number;
  minAgl: number;
  /** Last LOCAL position (the impact point once it is gone). */
  lx: number;
  ly: number;
  lz: number;
  /** Gun hits taken. */
  hits: number;
  downed: boolean;
  target: WeaponTarget;
  /** Horizontal miss distance from the mark (m), −1 = not landed. */
  miss: number;
  /** Its scatter offset from the mark (m): kept while it follows a ship. */
  sx: number;
  sz: number;
}

export interface Strike {
  id: number;
  name: string;
  /** ABSOLUTE mark; LOCAL y. */
  ax: number;
  az: number;
  ay: number;
  /** ABSOLUTE launch point and the bearing (rad, yaw convention) the missiles fly. */
  lx: number;
  lz: number;
  yaw: number;
  missiles: Missile[];
  done: boolean;
  close: boolean;
  /** Game-clock time of the call and the estimated first impact. */
  t0: number;
  eta: number;
  /** An SH01 ship (map marker id) the missiles chase: their aim leads its predicted position. */
  follow: string | null;
  /** Warheads that went off so far (STRIKE CAM: slow-mo on the first). */
  hits: number;
}

export interface CruiseLog {
  id: number;
  name: string;
  mark: { x: number; z: number };
  launchKm: number;
  bearing: number;
  impacts: number[];
  downed: number;
  minAgl: number;
}

const _p = new THREE.Vector3();
const _d = new THREE.Vector3();
const _a = new THREE.Vector3();
const _me = new THREE.Vector3();
const DOWN = new THREE.Vector3(0, -1, 0);
const WORLD_RAY = groups(G.ALL, G.WORLD);

/** A Tomahawk-ish cruise missile: body, ogive nose, pop-out wings, X tail, belly inlet. Nose +Z, ~6 m. */
function cruiseGeo(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const add = (g: THREE.BufferGeometry, col: number) => {
    const p = g.index ? g.toNonIndexed() : g;
    if (p !== g) g.dispose();
    p.deleteAttribute('uv');
    const c = new THREE.Color(col);
    const arr = new Float32Array(p.attributes.position.count * 3);
    for (let i = 0; i < arr.length; i += 3) c.toArray(arr, i);
    p.setAttribute('color', new THREE.BufferAttribute(arr, 3));
    parts.push(p);
  };
  const R = 0.27, L = 5.4;
  add(new THREE.CylinderGeometry(R, R, L, 14).rotateX(Math.PI / 2), 0xd8dad6);
  add(new THREE.SphereGeometry(R, 14, 8, 0, Math.PI * 2, 0, Math.PI / 2).scale(1, 2.4, 1).rotateX(Math.PI / 2).translate(0, 0, L / 2), 0x4a4d57);
  add(new THREE.CylinderGeometry(R * 0.9, R, 0.25, 14).rotateX(Math.PI / 2).translate(0, 0, -L / 2 - 0.1), 0x2e3038);
  add(new THREE.BoxGeometry(2.7, 0.05, 0.5).translate(0, -0.05, 0.3), 0xc9ccc8);
  for (let k = 0; k < 4; k++) {
    const a = (k * Math.PI) / 2 + Math.PI / 4;
    add(new THREE.BoxGeometry(0.04, 0.62, 0.42).translate(0, R + 0.25, -L / 2 + 0.3).rotateZ(a), 0xc9ccc8);
  }
  add(new THREE.BoxGeometry(0.3, 0.16, 0.8).translate(0, -R - 0.04, -L / 2 + 1.1), 0x2e3038);
  const g = mergeGeometries(parts)!;
  for (const p of parts) p.dispose();
  return g;
}

export class Cruise {
  readonly def: WeaponDef;
  readonly downDef: WeaponDef;
  private strikes: Strike[] = [];
  private missiles: Missile[] = [];
  private seq = 0;
  clock = 0;
  private offs: (() => void)[] = [];
  private mat: THREE.MeshStandardMaterial | null = null;
  /** The last strike's log (acceptance: impacts within 30 m, min AGL ≥ 20 m). */
  log: CruiseLog | null = null;
  /** Launched since boot. */
  fired = 0;
  /** The strike called last (STRIKE CAM). */
  last: Strike | null = null;
  readonly source: TargetSource;

  constructor(private ctx: GameContext, private sound: StrikeSound, private danger: DangerFlash) {
    const C = ACFG.cruise;
    this.def = {
      id: 'cruiseMissile', name: 'Cruise missile', icon: '🚀', hosts: [], category: 'air',
      fire: { mode: 'semi', rate: 1, spreadRad: 0 }, alt: 'none', mag: 1, reloadS: 0,
      projectile: { kind: 'homing', speed: C.speed, boostS: 0.05, life: 150, model: 'cruise', trail: 'ribbon', flame: 2.2, persist: true, flight: (f) => this.fly(f) },
      // a penetrating warhead: through the roof, it goes off inside
      hit: { kind: 'explosion', radius: C.radius, impulse: C.impulse, fx: 'huge', dp: C.dp, warhead: 'big', penetrate: 6 },
      color: 0xffd9a0, sound: 'none', blurb: 'Terrain-hugging cruise missile (airstrikes).',
    };
    this.downDef = {
      id: 'cruiseDown', name: 'Cruise missile (shot down)', icon: '💥', hosts: [], category: 'air',
      fire: { mode: 'semi', rate: 1, spreadRad: 0 }, alt: 'none', mag: 1, reloadS: 0,
      projectile: { kind: 'rocket', speed: 1, life: 1 },
      hit: { kind: 'explosion', radius: 9, impulse: 6000, fx: 'big', dp: 200 },
      sound: 'none',
    };
    // X01 target source: live cruise missiles are lockable air targets
    this.source = {
      id: 'airstrikes.cruise',
      collect: (center, radius, out) => {
        for (const m of this.missiles) {
          if (!m.launched || m.over || !this.live(m)) continue;
          this.refreshTarget(m);
          if (m.target.pos.distanceToSquared(center) > radius * radius) continue;
          out.push(m.target);
        }
      },
    };
  }

  init(): void {
    const w = this.ctx.weapons as Weapons | undefined;
    if (!w) return;
    w.registerWeapon(this.def);
    w.registerWeapon(this.downDef);
    w.registerTargetSource(this.source);
    const ev = this.ctx.events;
    this.offs.push(
      ev.on('weaponHit', (e) => this.onBlast(e.weapon, e.position)),
      ev.on('weaponFired', (e) => this.onShot(e.weapon, e.position, e.dir, e.team)),
      // the last-known LOCAL positions (impact log, the cam's range test) move with the world
      ev.on('originShift', ({ delta }) => {
        for (const m of this.missiles) {
          m.lx -= delta.x;
          m.lz -= delta.z;
        }
      }),
    );
  }

  /** The cruise model in X01's projectile meshes (after X01's init: its Models exist then). Also on the first launch. */
  warmup(): void {
    const w = this.ctx.weapons as Weapons | undefined;
    if (!w?.models || w.models.has('cruise')) return;
    this.mat ??= new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.5, metalness: 0.3, emissive: 0x161616 });
    const geo = cruiseGeo();
    w.models.addModel('cruise', geo, this.mat, 1, true, 24);
    warmMaterials(this.ctx, [{ material: this.mat, instanced: true, geometry: geo }]);
  }

  dispose(): void {
    for (const o of this.offs) o();
    this.offs.length = 0;
    this.cancel();
    this.mat?.dispose();
    this.mat = null;
  }

  get active(): number {
    return this.strikes.length;
  }

  /** Missiles in the air now. */
  get inFlight(): number {
    let n = 0;
    for (const m of this.missiles) if (m.launched && !m.over) n++;
    return n;
  }

  /**
   * Call a strike on an ABSOLUTE mark (y LOCAL: the surface there). Report text ("error: …").
   */
  call(o: { ax: number; az: number; ay: number; name: string; count?: number; far?: boolean; follow?: string | null }): string {
    const C = ACFG.cruise;
    const w = this.ctx.weapons as Weapons | undefined;
    if (!w) return 'error: the weapon system is off (cruise missiles are X01 projectiles)';
    if (this.strikes.length >= C.maxActive) return `error: ${this.strikes.length} cruise strikes are already inbound (strike cancel)`;
    const n = THREE.MathUtils.clamp(Math.round(o.count ?? C.count), C.minCount, C.maxCount);
    const D = o.far ? C.farDist : C.launchDist;
    const yaw = this.bestBearing(o.ax, o.az, D);
    // the launch point: D out on that bearing (the missiles fly back along it, toward the mark)
    const lx = o.ax - Math.sin(yaw) * D;
    const lz = o.az - Math.cos(yaw) * D;
    const s: Strike = {
      id: ++this.seq, name: o.name, ax: o.ax, az: o.az, ay: o.ay, lx, lz, yaw, missiles: [], done: false, close: false,
      t0: this.clock, eta: this.clock + D / C.speed + 1.6, follow: o.follow ?? null, hits: 0,
    };
    for (let k = 0; k < n; k++) {
      // the first one on the mark, the others scattered within `scatter` m
      const r = k === 0 ? 0 : C.scatter * Math.sqrt(Math.random());
      const a = Math.random() * Math.PI * 2;
      const m: Missile = {
        strike: s, k, at: this.clock + k * C.gap, i: -1, seq: -1, launched: false, over: false,
        ax: o.ax + Math.cos(a) * r, az: o.az + Math.sin(a) * r, ay: o.ay, phase: 0, hdg: yaw, vy: 0, want: 0, sampleT: 0, rayT: 0,
        roof: -Infinity, minAgl: Infinity, lx: 0, ly: 0, lz: 0, hits: 0, downed: false, miss: -1, sx: Math.cos(a) * r, sz: Math.sin(a) * r,
        target: null as unknown as WeaponTarget,
      };
      m.target = this.makeTarget(m);
      s.missiles.push(m);
      this.missiles.push(m);
    }
    this.strikes.push(s);
    this.last = s;
    // DANGER CLOSE: the mark within 60 m of you (they come anyway)
    const off = this.ctx.origin.offset;
    if (playerAt(this.ctx, _me) && len2(o.ax - off.x - _me.x, o.az - off.z - _me.z) < ACFG.dangerClose) {
      s.close = true;
      this.danger.flash();
    }
    this.log = { id: s.id, name: o.name, mark: { x: Math.round(o.ax), z: Math.round(o.az) }, launchKm: +(D / 1000).toFixed(1), bearing: Math.round(((yaw / DEG) % 360 + 360) % 360), impacts: [], downed: 0, minAgl: -1 };
    // launch the first one now (the camera rides it)
    this.update(0);
    const eta = Math.round(s.eta - this.clock);
    return `🚀 ${n} cruise missile${n > 1 ? 's' : ''} on ${o.name}: launched ${(D / 1000).toFixed(0)} km out (bearing ${this.log.bearing}°, the lowest ground), ${C.agl} m over the terrain, pop-up at ${(C.popDist / 1000).toFixed(0)} km · first impact in ≈ ${eta} s, then every ${C.gap} s${s.close ? ' · ⚠ DANGER CLOSE' : ''}`;
  }

  /** Stop the launches still to come (missiles in the air fly on). */
  cancel(): number {
    let n = 0;
    for (const s of this.strikes) {
      for (const m of s.missiles) if (!m.launched && !m.over) {
        m.over = true;
        n++;
      }
    }
    return n;
  }

  /**
   * The bearing with the lowest ground: 16 bearings × 12 samples of the natural terrain (the sea counts as 0) out to
   * D; score = highest + ¼ mean. Returns the YAW (rad) the missiles fly (from the launch point to the mark).
   */
  private bestBearing(ax: number, az: number, D: number): number {
    const nB = Math.max(4, ACFG.cruise.bearings | 0);
    const nS = 12;
    const sea = CONFIG.world.waterLevel;
    let best = 0;
    let bs = Infinity;
    const ph = Math.random() * ((Math.PI * 2) / nB);
    for (let b = 0; b < nB; b++) {
      const a = ph + (b * Math.PI * 2) / nB;
      const dx = Math.sin(a), dz = Math.cos(a);
      let hi = -Infinity, sum = 0;
      for (let k = 1; k <= nS; k++) {
        const s = (D * k) / nS;
        const h = Math.max(sea, naturalHeightAbs(ax + dx * s, az + dz * s));
        if (h > hi) hi = h;
        sum += h;
      }
      const score = hi + 0.25 * (sum / nS);
      if (score < bs) {
        bs = score;
        best = a;
      }
    }
    // a = the direction from the mark OUT to the launch point; the missiles fly the opposite way
    return best + Math.PI;
  }

  /** The X01 target of a missile (lockable: AAMs, homing launchers, the jets' seekers). */
  private makeTarget(m: Missile): WeaponTarget {
    return {
      key: `cruise:${m.strike.id}:${m.k}`, kind: 'plane', label: 'Cruise missile', pos: new THREE.Vector3(), vel: new THREE.Vector3(),
      radius: 3, heat: ACFG.cruise.heat, stealth: 0,
      alive: () => m.launched && !m.over && this.live(m),
      refresh: () => this.refreshTarget(m),
    };
  }

  private refreshTarget(m: Missile): void {
    const P = (this.ctx.weapons as Weapons | undefined)?.pool;
    if (!P || !this.live(m)) return;
    const i = m.i;
    m.target.pos.set(P.px[i], P.py[i], P.pz[i]);
    m.target.vel.set(P.vx[i], P.vy[i], P.vz[i]);
  }

  private live(m: Missile): boolean {
    const w = this.ctx.weapons as Weapons | undefined;
    return !!w && m.i >= 0 && w.isLive(m.i, m.seq);
  }

  /** Game time: launches, impact bookkeeping, the turbojet sound. */
  update(dt: number): void {
    this.clock += dt;
    if (!this.missiles.length) {
      this.sound.engine(Infinity);
      return;
    }
    const w = this.ctx.weapons as Weapons | undefined;
    const P = w?.pool;
    const cam = this.ctx.engine.camera.position;
    let near = Infinity;
    for (let k = this.missiles.length - 1; k >= 0; k--) {
      const m = this.missiles[k];
      if (!m.over && !m.launched && this.clock >= m.at) this.launch(m);
      if (m.launched && !m.over) {
        if (w && P && w.isLive(m.i, m.seq)) {
          m.lx = P.px[m.i];
          m.ly = P.py[m.i];
          m.lz = P.pz[m.i];
          const d = len3(m.lx - cam.x, m.ly - cam.y, m.lz - cam.z);
          if (d < near) near = d;
        } else this.resolve(m);
      }
      if (m.over) {
        this.missiles.splice(k, 1);
      }
    }
    this.sound.engine(near);
    for (let k = this.strikes.length - 1; k >= 0; k--) {
      const s = this.strikes[k];
      let open = false;
      for (const m of s.missiles) if (!m.over) open = true;
      if (!open) {
        s.done = true;
        this.strikes.splice(k, 1);
        if (this.last === s) this.last = null;
        this.finish(s);
      }
    }
  }

  private launch(m: Missile): void {
    const w = this.ctx.weapons as Weapons | undefined;
    if (!w) {
      m.over = true;
      return;
    }
    if (!w.models?.has('cruise')) this.warmup();
    const C = ACFG.cruise;
    const s = m.strike;
    const off = this.ctx.origin.offset;
    // side by side on the launch line, 40 m apart
    const side = (m.k - (s.missiles.length - 1) / 2) * 40;
    const cx = Math.cos(s.yaw), cz = -Math.sin(s.yaw);
    const ax = s.lx + cx * side, az = s.lz + cz * side;
    const g = Math.max(CONFIG.world.waterLevel, naturalHeightAbs(ax, az));
    _p.set(ax - off.x, g + C.agl, az - off.z);
    _d.set(Math.sin(s.yaw), 0, Math.cos(s.yaw));
    const i = w.spawnProjectile({ weapon: this.def, position: _p, dir: _d, speed: C.speed });
    m.launched = true;
    if (i < 0) {
      m.over = true;
      return;
    }
    m.i = i;
    m.seq = w.lastSeq ?? -1;
    m.hdg = s.yaw;
    m.vy = 0;
    m.want = _p.y;
    m.lx = _p.x;
    m.ly = _p.y;
    m.lz = _p.z;
    this.fired++;
  }

  /** It is gone from the pool: where it went off (miss distance from the mark) or it was shot down. */
  private resolve(m: Missile): void {
    m.over = true;
    const off = this.ctx.origin.offset;
    if (!m.downed) {
      m.miss = len2(m.lx + off.x - m.strike.ax, m.lz + off.z - m.strike.az);
      m.strike.hits++;
    }
    const L = this.log;
    if (L && L.id === m.strike.id) {
      if (m.downed) L.downed++;
      else L.impacts.push(Math.round(m.miss));
      if (Number.isFinite(m.minAgl)) L.minAgl = L.minAgl < 0 ? Math.round(m.minAgl) : Math.min(L.minAgl, Math.round(m.minAgl));
    }
    // DANGER CLOSE: the warhead landed near you
    if (!m.downed && playerAt(this.ctx, _me) && len3(m.lx - _me.x, m.ly - _me.y, m.lz - _me.z) < ACFG.dangerClose) this.danger.flash(0.8);
  }

  private finish(s: Strike): void {
    let hit = 0, down = 0;
    for (const m of s.missiles) {
      if (m.downed) down++;
      else if (m.miss >= 0) hit++;
    }
    this.ctx.events.emit('toast', { text: `✅ Cruise strike on ${s.name}: ${hit} hit${down ? ` · ${down} shot down` : ''}`, ms: 1800 });
  }

  // ───────────────────────────── the flight (X01 fixed step) ─────────────────────────────
  private find(i: number, seq: number): Missile | null {
    for (const m of this.missiles) if (m.i === i && m.seq === seq) return m;
    return null;
  }

  private fly(f: FlightStep): void {
    const m = this.find(f.i, f.seq);
    if (!m) return;
    const C = ACFG.cruise;
    const v = C.speed;
    f.speed = v;
    f.inherit.set(0, 0, 0);
    f.guide = false;
    const off = this.ctx.origin.offset;
    const ax = m.ax - off.x, az = m.az - off.z, ay = m.ay;
    const px = f.pos.x, py = f.pos.y, pz = f.pos.z;
    m.lx = px;
    m.ly = py;
    m.lz = pz;
    const hx = ax - px, hz = az - pz;
    const dH = len2(hx, hz);
    const dist = len3(hx, ay - py, hz);
    // on the mark (or past it in the dive): go off now
    if (dist < 3 + v * f.dt || (m.phase === 2 && dist < 40 && hx * f.dir.x + (ay - py) * f.dir.y + hz * f.dir.z < 0)) {
      f.detonate = true;
      return;
    }
    const dt = f.dt;
    if (m.phase === 0 && dH < C.popDist) m.phase = 1;
    if (m.phase === 1 && Math.atan2(py - ay, dH) >= C.diveDeg * DEG) m.phase = 2;
    if (m.phase === 2) {
      _p.set(px, py, pz);
      _a.set(ax, ay, az);
      _d.copy(f.dir);
      steer(_d, _p, v, _a, null, dist, dt, GUIDE);
      f.dir.copy(_d);
      return;
    }
    // heading toward the mark (turn-rate limited)
    const want = Math.atan2(hx, hz);
    let err = want - m.hdg;
    err = Math.atan2(Math.sin(err), Math.cos(err));
    const turn = C.turnRate * dt;
    m.hdg += THREE.MathUtils.clamp(err, -turn, turn);
    // the altitude it wants: terrain-following, or the pop-up ceiling (never below the terrain-following floor)
    m.sampleT -= dt;
    if (m.sampleT <= 0) {
      m.sampleT = 0.1;
      this.sample(m, px, py, pz);
    }
    const target = m.phase === 0 ? m.want : Math.max(ay + C.popAlt, m.want);
    const vMax = v * Math.sin((m.phase === 1 ? C.popDeg : C.climbDeg) * DEG);
    const vMin = -v * Math.sin(C.descentDeg * DEG);
    const vyCmd = THREE.MathUtils.clamp((target - py) * (m.phase === 1 ? 2 : 1.3), vMin, vMax);
    // vertical acceleration ≤ 6 g (smooth on the samples, quick enough to clear a hill seen 2 s ahead)
    const acc = 6 * 9.81 * dt;
    m.vy += THREE.MathUtils.clamp(vyCmd - m.vy, -acc, acc);
    const vy = THREE.MathUtils.clamp(m.vy, -v * 0.9, v * 0.9);
    const vh = Math.sqrt(Math.max(0, v * v - vy * vy));
    f.dir.set(Math.sin(m.hdg) * vh, vy, Math.cos(m.hdg) * vh).multiplyScalar(1 / v);
  }

  /**
   * Terrain following (10 Hz): the highest of the natural ground (+ agl, 15 m over water) under it and 0.5 / 1 / 2 s
   * ahead, and (5 Hz, near you where colliders exist) a ray down at the 1 s point for roofs, bridges, towers.
   */
  private sample(m: Missile, px: number, py: number, pz: number): void {
    const C = ACFG.cruise;
    const off = this.ctx.origin.offset;
    // a ship: aim where it will be when this missile gets there (its SH01 map marker, ABSOLUTE)
    const fid = m.strike.follow;
    if (fid) {
      const mk = mapMarkers.find(this.ctx, 'ship', fid);
      if (mk && !mk.hit) {
        const tgo = len2(mk.ax - off.x - px, mk.az - off.z - pz) / C.speed;
        const lead = (mk.speed ?? 0) * tgo;
        const h = mk.heading * DEG;
        m.ax = mk.ax + Math.sin(h) * lead + m.sx * 0.3;
        m.az = mk.az - Math.cos(h) * lead + m.sz * 0.3;
        m.ay = CONFIG.world.waterLevel + 7;
        m.strike.ax = mk.ax;
        m.strike.az = mk.az;
      }
    }
    const v = C.speed;
    const sx = Math.sin(m.hdg) * v, sz = Math.cos(m.hdg) * v;
    const sea = CONFIG.world.waterLevel;
    let want = -Infinity;
    const g0 = naturalHeightAbs(px + off.x, pz + off.z);
    const agl = py - Math.max(g0, sea);
    if (agl < m.minAgl) m.minAgl = agl;
    for (let k = 0; k < 4; k++) {
      const t = k === 0 ? 0 : k === 1 ? C.look1 : k === 2 ? C.look2 : C.look3;
      const g = k === 0 ? g0 : naturalHeightAbs(px + sx * t + off.x, pz + sz * t + off.z);
      const h = g < sea - 0.5 ? sea + C.aglWater : g + C.agl;
      if (h > want) want = h;
    }
    m.rayT -= 0.1;
    if (m.rayT <= 0) {
      m.rayT = 0.2;
      m.roof = -Infinity;
      const w = this.ctx.weapons as Weapons | undefined;
      if (w) {
        _p.set(px + sx * C.look2, py + 400, pz + sz * C.look2);
        const hit = w.hs.cast(_p, DOWN, 800, null, false, WORLD_RAY);
        if (hit) m.roof = hit.point.y;
      }
    }
    if (m.roof > -Infinity) want = Math.max(want, m.roof + C.agl * 0.7);
    m.want = want;
  }

  // ───────────────────────────── shooting them down ─────────────────────────────
  /** Any blast (not ours) within its reach (≥ 6 m) of a cruise missile sets it off where it is. */
  private onBlast(weapon: string, pos: THREE.Vector3): void {
    if (weapon === this.def.id || weapon === this.downDef.id || !this.missiles.length) return;
    const w = this.ctx.weapons as Weapons | undefined;
    if (!w) return;
    let r = 6;
    const defs = w.defs;
    if (defs) for (const d of defs) if (d.id === weapon) {
      r = Math.max(6, d.hit.radius * 0.8);
      break;
    }
    for (const m of this.missiles) {
      if (!m.launched || m.over || !this.live(m)) continue;
      const P = w.pool!;
      if (len3(P.px[m.i] - pos.x, P.py[m.i] - pos.y, P.pz[m.i] - pos.z) < r) this.shootDown(m);
    }
  }

  /** Gunfire (yours): a round passing within ~4 m of a missile is a hit; 3 hits and it goes. */
  private onShot(weapon: string, pos: THREE.Vector3, dir: THREE.Vector3, team?: string): void {
    if (team !== 'player' || !this.missiles.length) return;
    const w = this.ctx.weapons as Weapons | undefined;
    const P = w?.pool;
    if (!w || !P) return;
    let gun = false;
    const defs = w.defs;
    if (defs) for (const d of defs) if (d.id === weapon) {
      gun = d.category === 'gun';
      break;
    }
    if (!gun) return;
    for (const m of this.missiles) {
      if (!m.launched || m.over || !this.live(m)) continue;
      const i = m.i;
      const rx = P.px[i] - pos.x, ry = P.py[i] - pos.y, rz = P.pz[i] - pos.z;
      const along = rx * dir.x + ry * dir.y + rz * dir.z;
      if (along < 0 || along > 2000) continue;
      const miss = len3(rx - dir.x * along, ry - dir.y * along, rz - dir.z * along);
      if (miss < 4 + along * 0.004 && ++m.hits >= 3) this.shootDown(m);
    }
  }

  /** It goes off in the air: a blast where it is, debris, the toast. */
  private shootDown(m: Missile): void {
    const w = this.ctx.weapons as Weapons | undefined;
    if (!w || m.over || m.downed) return;
    const P = w.pool!;
    const i = m.i;
    _p.set(P.px[i], P.py[i], P.pz[i]);
    _d.set(P.vx[i], P.vy[i], P.vz[i]);
    m.downed = true;
    w.removeProjectile(i, m.seq);
    this.resolve(m);
    w.damage({ position: _p, radius: this.downDef.hit.radius, impulse: this.downDef.hit.impulse, kind: 'explosion', source: `weapons.${this.downDef.id}`, dir: _d }, this.downDef);
    this.ctx.fx.debrisBurst?.({ position: _p, velocity: _d.multiplyScalar(0.6), count: 14, size: 0.6, kind: 'metal' });
    this.ctx.events.emit('toast', { text: '🎯 Cruise missile shot down!', ms: 1500 });
  }

  /** STRIKE CAM: the first live missile of strike s (pool slot + seq), or null. */
  lead(s: Strike): Missile | null {
    for (const m of s.missiles) if (m.launched && !m.over && this.live(m)) return m;
    return null;
  }

  /** Seconds (game) until the first missile of s still flying reaches its mark (rough: its distance / speed). */
  etaOf(s: Strike): number {
    const m = this.lead(s);
    if (!m) return -1;
    const off = this.ctx.origin.offset;
    const C = ACFG.cruise;
    const d = len3(m.ax - off.x - m.lx, m.ay - m.ly, m.az - off.z - m.lz);
    // the pop-up adds roughly its climb and dive
    return (d + (m.phase === 0 ? C.popAlt * 0.8 : 0)) / C.speed;
  }

  /** Agent state. */
  info(): { strikes: number; inFlight: number; next: number } {
    let next = -1;
    for (const m of this.missiles) if (!m.launched && !m.over) {
      const t = m.at - this.clock;
      if (next < 0 || t < next) next = t;
    }
    return { strikes: this.strikes.length, inFlight: this.inFlight, next: next < 0 ? -1 : +next.toFixed(1) };
  }

  /** Every missile of every strike (STRIKE CAM / agent). */
  get list(): readonly Strike[] {
    return this.strikes;
  }
}
