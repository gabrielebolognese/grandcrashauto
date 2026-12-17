import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { newWaterInfo, waterInfoAbs, type WaterInfo } from '../../terrain/gen/water';
import type { FlightStep, WeaponDef, WeaponHost, WeaponTarget } from '../weapons/types';
import { LCFG } from './config';
import { DIMS } from './model';

/**
 * T7-N07 · the Leviathan's weapons (X01, host kind 'wig'):
 *  - `leviathan.cannon`: twin 23 mm tail turret on the dorsal ring, ballistic rounds at 50 / s, aimed at the crosshair
 *    through 360° (the turret head follows the camera), hits the sky and the sea;
 *  - `leviathan.missile`: the sea-skimming anti-ship missile, fired in PAIRS from the dorsal tubes (custom fire: X01
 *    keeps the magazine of 6 + the lock: SH05 ship targets + planes on the water); each round is a `leviathan.skimmer`
 *    projectile flying our profile: out of the tube, down to 6 m over the waves (terrain + 20 m over land), 900 km/h,
 *    a fan that closes on the target, into the waterline. A hit holes the ship (SH03 40 m²): a liner lists, a container
 *    ship / tanker / ferry hit twice splits in two.
 * Salvo (V / SPECIAL1 / SALVO): all six in pairs, 0.45 s apart.
 */

const DEG = Math.PI / 180;
const _p = new THREE.Vector3();
const _d = new THREE.Vector3();
const _t = new THREE.Vector3();

interface Skimmer {
  i: number;
  seq: number;
  tgt: WeaponTarget | null;
  ship: string | null;
  /** ABSOLUTE fixed aim (no target) */
  ax: number;
  az: number;
  /** fan offset (m, to the right of the line) closing with the distance */
  fan: number;
  hdg: number;
  vy: number;
  level: number;
  ground: number;
  sampleT: number;
  sprayT: number;
  done: boolean;
}

interface Pending {
  at: number;
  tube: number;
  tgt: WeaponTarget | null;
  ship: string | null;
  ax: number;
  az: number;
  fan: number;
}

export interface LevWeaponHost {
  readonly ctx: GameContext;
  /** the player's craft root / velocity / body (null = not flying one) */
  readonly hostObject: THREE.Object3D | null;
  hostVelocity(out: THREE.Vector3): THREE.Vector3;
  readonly hostBody: import('@dimforge/rapier3d-compat').RigidBody | null;
}

export class LevWeapons {
  private ready = false;
  private host: WeaponHost | null = null;
  private readonly flying: Skimmer[] = [];
  private readonly queue: Pending[] = [];
  private readonly hits = new Map<string, number>();
  private readonly wi: WaterInfo = newWaterInfo();
  private offs: (() => void)[] = [];
  private tube = 0;
  /** launched since boot / in the air now */
  fired = 0;
  lastSalvo = '';
  readonly skimDef: WeaponDef;

  constructor(private H: LevWeaponHost) {
    const C = LCFG;
    this.skimDef = {
      id: 'leviathan.skimmer', name: 'Sea-skimmer', icon: '🚀', hosts: [], category: 'launcher',
      fire: { mode: 'semi', rate: 1, spreadRad: 0 }, alt: 'none', mag: 1, reloadS: 0,
      projectile: { kind: 'homing', speed: C.missileKmh / 3.6, boostS: 0.5, life: 90, model: 'missile', trail: 'ribbon', flame: 1.6, flight: (f) => this.fly(f) },
      hit: { kind: 'explosion', radius: C.missileR, impulse: C.missileImpulse, fx: 'huge', dp: C.missileDp, warhead: 'big' },
      color: 0xffe2b8, sound: 'none', blurb: 'Leviathan sea-skimming missile (one round).',
    };
  }

  defs(): WeaponDef[] {
    const C = LCFG;
    return [
      {
        id: 'leviathan.cannon', name: 'Twin 23 mm tail turret', icon: '🔥', hosts: ['wig'], category: 'gun',
        fire: { mode: 'auto', rate: C.cannonRate, spreadRad: 0.35 * DEG }, alt: 'zoom', mag: 600, reloadS: 3,
        heatMax: 300, coolPerS: 35,
        projectile: { kind: 'ballistic', speed: 980, gravity: 1, drag: 0, life: 2.5, model: 'bullet', tracerEvery: 2, streak: 14, range: 2200 },
        hit: { kind: 'bullet', radius: 0.6, impulse: 1000, fx: 'sparks', dp: 9 },
        aim: 'camera', color: 0xffc070, sound: 'cannon', blurb: 'Twin 23 mm on the dorsal ring: 50 rounds a second anywhere around you, sky and sea.',
      },
      {
        id: 'leviathan.missile', name: 'Sea-skimmers (pairs)', icon: '🚀', hosts: ['wig'], category: 'launcher',
        fire: { mode: 'semi', rate: 1.2, spreadRad: 0 }, alt: 'lock', mag: 6, reloadS: 24,
        projectile: { kind: 'rocket', speed: 1, life: 1 },
        hit: { kind: 'explosion', radius: C.missileR, impulse: C.missileImpulse, fx: 'none', dp: C.missileDp },
        lock: { range: C.missileRange, cone: 5 * DEG, time: 1.2, kinds: ['ship', 'plane'], rangeByKind: { ship: C.missileRange, plane: 6000 }, style: 'red' },
        aim: 'camera', color: 0xffe2b8, sound: 'none',
        custom: (w) => this.firePair(w.target, w.aim),
        blurb: 'A pair from the dorsal tubes per shot: 6 m over the waves at 900 km/h, into the waterline. Hold ALT to lock a ship.',
      },
      this.skimDef,
    ];
  }

  /** X01 registrations (X01 inits after this feature: on the first use). */
  ensure(): boolean {
    if (this.ready) return true;
    const w = this.H.ctx.weapons;
    if (!w) return false;
    this.ready = true;
    for (const d of this.defs()) w.registerWeapon(d);
    this.host = {
      id: 'player.wig', kind: 'wig', team: 'player', object: new THREE.Object3D(), aim: 'camera',
      mounts: [
        { name: 'gunL', local: new THREE.Vector3(DIMS.turret.x + 0.45, DIMS.turret.y + 0.4, DIMS.turret.z), dir: new THREE.Vector3(0, 0, 1) },
        { name: 'gunR', local: new THREE.Vector3(DIMS.turret.x - 0.45, DIMS.turret.y + 0.4, DIMS.turret.z), dir: new THREE.Vector3(0, 0, 1) },
      ],
      velocity: (out) => this.H.hostVelocity(out),
      excludeBody: null,
    };
    w.registerHostProvider('wig', () => {
      const o = this.H.hostObject;
      if (!o || this.H.ctx.game.mode !== 'wig') return null;
      const h = this.host!;
      h.object = o;
      h.excludeBody = this.H.hostBody;
      return h;
    });
    this.offs.push(
      this.H.ctx.events.on('weaponHit', (e) => {
        if (e.weapon === 'leviathan.skimmer') this.onHit(e.position);
      }),
    );
    return true;
  }

  get inFlight(): number {
    return this.flying.length + this.queue.length;
  }

  /** One pair (X01 FIRE with the missile selected). */
  private firePair(target: WeaponTarget | null, aim: THREE.Vector3): void {
    const o = this.H.ctx.origin.offset;
    const t = this.H.ctx.engine.time;
    for (let k = 0; k < 2; k++) this.queue.push({ at: t + k * 0.22, tube: this.tube++ % 6, tgt: target, ship: null, ax: aim.x + o.x, az: aim.z + o.z, fan: (k ? 1 : -1) * 40 });
  }

  /** The salvo: n (1–6) in pairs at a target (lock) / a ship id / an ABSOLUTE point. Report text. */
  salvo(n: number, aim: { tgt?: WeaponTarget | null; ship?: string | null; ax: number; az: number; name: string }): string {
    if (!this.ensure()) return 'error: the weapon system is off';
    if (!this.H.hostObject) return 'error: not in the Leviathan';
    const k = Math.max(1, Math.min(6, Math.round(n)));
    const t = this.H.ctx.engine.time;
    for (let i = 0; i < k; i++) {
      // a fan: ±60 / ±150 / ±240 m, closing on the target
      const fan = (i % 2 ? 1 : -1) * (60 + 90 * Math.floor(i / 2));
      this.queue.push({ at: t + Math.floor(i / 2) * 0.45 + (i % 2) * 0.12, tube: i % 6, tgt: aim.tgt ?? null, ship: aim.ship ?? null, ax: aim.ax, az: aim.az, fan });
    }
    this.lastSalvo = aim.name;
    return `🚀 ${k} sea-skimmer${k > 1 ? 's' : ''} → ${aim.name}`;
  }

  /** Per frame: the launch queue (pairs leave the tubes). */
  update(): void {
    if (!this.queue.length) return;
    const ctx = this.H.ctx;
    const w = ctx.weapons;
    const root = this.H.hostObject;
    const now = ctx.engine.time;
    for (let i = this.queue.length - 1; i >= 0; i--) {
      const q = this.queue[i];
      if (q.at > now) continue;
      this.queue.splice(i, 1);
      if (!w || !root) continue;
      root.updateMatrixWorld();
      _p.copy(DIMS.tubes[q.tube]).applyMatrix4(root.matrixWorld);
      _d.copy(DIMS.tubeDir).transformDirection(root.matrixWorld);
      const idx = w.spawnProjectile({ weapon: this.skimDef, position: _p, dir: _d, inherit: this.H.hostVelocity(_t), speed: 60, exclude: this.H.hostBody, target: q.tgt });
      if (idx < 0) continue;
      const yaw = Math.atan2(_d.x, _d.z);
      this.flying.push({ i: idx, seq: w.lastSeq ?? -1, tgt: q.tgt, ship: q.ship, ax: q.ax, az: q.az, fan: q.fan, hdg: yaw, vy: _d.y * 60, level: NaN, ground: -1e4, sampleT: 0, sprayT: 0, done: false });
      this.fired++;
      try {
        ctx.fx.smoke(_p, 1.4);
        ctx.fx.flash?.(_p.x, _p.y, _p.z, 6, 9, 120);
      } catch {
        /* fx off */
      }
      if (this.flying.length > 24) this.flying.shift();
    }
  }

  private find(i: number, seq: number): Skimmer | null {
    for (const m of this.flying) if (m.i === i && m.seq === seq) return m;
    return null;
  }

  /** X01 fixed-step hook of every skimmer. */
  private fly(f: FlightStep): void {
    const m = this.find(f.i, f.seq);
    if (!m) return;
    const ctx = this.H.ctx;
    const C = LCFG;
    const dt = f.dt;
    const v = C.missileKmh / 3.6;
    // boost: out of the tube at 60 m/s, full speed in ~1 s; the launch velocity bleeds off
    f.speed = Math.min(v, 60 + f.t * 220);
    f.inherit.multiplyScalar(Math.max(0, 1 - dt * 1.5));
    f.guide = false;
    const o = ctx.origin.offset;
    // the aim point (LOCAL)
    if (m.tgt && m.tgt.alive()) {
      m.tgt.refresh?.();
      _t.copy(m.tgt.pos);
    } else if (m.ship) {
      const s = ctx.ships?.get(m.ship);
      if (s) {
        m.ax = s.ax;
        m.az = s.az;
      }
      _t.set(m.ax - o.x, 0, m.az - o.z);
    } else _t.set(m.ax - o.x, 0, m.az - o.z);
    const px = f.pos.x, py = f.pos.y, pz = f.pos.z;
    // terrain / water under it (5 Hz)
    m.sampleT -= dt;
    if (m.sampleT <= 0) {
      m.sampleT = 0.2;
      const T = ctx.terrain as { waterInfo?: (x: number, z: number, out?: WaterInfo) => WaterInfo } | undefined;
      const I = T?.waterInfo ? T.waterInfo(px, pz, this.wi) : waterInfoAbs(px + o.x, pz + o.z, this.wi);
      m.level = I.kind !== 'none' ? I.level : NaN;
      try {
        // the highest ground under it and 1 s ahead
        const g0 = ctx.world.groundHeightAt(px, pz);
        const g1 = ctx.world.groundHeightAt(px + f.dir.x * v, pz + f.dir.z * v);
        m.ground = Math.max(g0, g1);
      } catch {
        m.ground = -1e4;
      }
    }
    const wet = m.level === m.level && m.ground < m.level;
    const floor = wet ? m.level + C.missileAlt : m.ground + 20;
    const hx = _t.x - px, hz = _t.z - pz;
    const dH = Math.sqrt(hx * hx + hz * hz);
    const ty = (m.level === m.level ? m.level : Math.max(0, m.ground)) + 3;
    if (m.tgt) _t.y = m.tgt.pos.y;
    else _t.y = ty;
    if (dH < 14 && Math.abs(py - _t.y) < 14) {
      f.detonate = true;
      return;
    }
    if (f.t < 0.7) return; // out of the tube on its launch line
    // heading: toward the target + the fan offset (closing with the distance)
    const fanK = Math.min(1, Math.max(0, (dH - 400) / 3000));
    const rx = -hz / Math.max(1, dH), rz = hx / Math.max(1, dH);
    const want = Math.atan2(hx + rx * m.fan * fanK, hz + rz * m.fan * fanK);
    let err = want - m.hdg;
    err = Math.atan2(Math.sin(err), Math.cos(err));
    const turn = (dH < 800 ? 1.4 : 0.7) * dt;
    m.hdg += Math.max(-turn, Math.min(turn, err));
    // height: skim the floor; the last 500 m down to the waterline
    const yWant = dH < 500 ? Math.max(ty, Math.min(floor, _t.y)) : floor;
    const vyCmd = Math.max(-40, Math.min(60, (yWant - py) * 1.6));
    const acc = 5 * 9.81 * dt;
    m.vy += Math.max(-acc, Math.min(acc, vyCmd - m.vy));
    const sp = Math.max(1, f.speed);
    const vy = Math.max(-sp * 0.7, Math.min(sp * 0.7, m.vy));
    const vh = Math.sqrt(Math.max(0, sp * sp - vy * vy));
    f.dir.set(Math.sin(m.hdg) * vh, vy, Math.cos(m.hdg) * vh).multiplyScalar(1 / sp);
    // its own spray streak over the water
    m.sprayT -= dt;
    if (wet && py - m.level < 10 && m.sprayT <= 0 && ctx.fx.spraySheet) {
      m.sprayT = 1 / 15;
      _p.set(px, m.level + 0.2, pz);
      _d.set(-f.dir.x * 30, 3, -f.dir.z * 30);
      ctx.fx.spraySheet(_p, _d, 0.55);
    }
  }

  /** A skimmer went off: hole the ship there (SH03), split big hulls on the second hit. */
  private onHit(at: THREE.Vector3): void {
    const ctx = this.H.ctx;
    const S = ctx.ships;
    // the flight list: drop the finished ones (their pool slots are gone)
    const w = ctx.weapons as { live?: number } | undefined;
    if (w && (w.live ?? 1) === 0) this.flying.length = 0;
    if (!S) return;
    const o = ctx.origin.offset;
    const sh = S.nearest(at.x + o.x, at.z + o.z, 120);
    if (!sh) return;
    const id = sh.id;
    const type = sh.type;
    try {
      S.damage?.(id, { point: at.clone(), area: LCFG.missileHole, energy: 4e9 });
    } catch {
      /* ship gone */
    }
    const n = (this.hits.get(id) ?? 0) + 1;
    this.hits.set(id, n);
    if (n >= 2 && (type === 'container' || type === 'tanker' || type === 'ferry' || type === 'trawler' || type === 'yacht' || type === 'cruiser')) {
      try {
        S.split?.(id, 0.5);
      } catch {
        /* too small / gone */
      }
      this.hits.delete(id);
    }
    if (this.hits.size > 32) this.hits.clear();
  }

  /** Reset / Become: the queue goes (flying ones go off by themselves). */
  clearQueue(): void {
    this.queue.length = 0;
  }

  dispose(): void {
    for (const f of this.offs) f();
    this.offs.length = 0;
    this.queue.length = 0;
    this.flying.length = 0;
  }
}
