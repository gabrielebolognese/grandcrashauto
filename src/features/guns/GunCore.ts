import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { CONFIG } from '../../config';
import { Rng, hash32, hashString } from '../../core/rng';
import type { GameContext } from '../../game/contracts';
import { damageCore, type DamageInputLike } from '../weapons/compat';
import { weaponAt, weaponIndex } from '../weapons/registry';
import type { DamageRequest, GunHook, TargetKind, WeaponDef, WeaponHost, WeaponMount, WeaponTarget } from '../weapons/types';
import type { Weapons } from '../weapons/Weapons';
import type { Casings } from './Casings';
import { GCFG } from './config';
import type { Decals } from './Decals';
import type { GunModels } from './models';
import type { MuzzleFlash } from './MuzzleFlash';
import type { GunSound } from './sound';

const UP = new THREE.Vector3(0, 1, 0);
const DEG = Math.PI / 180;
// round flags
const F_TRACER = 1, F_RICO = 2;
// collider codes (Rapier handles are ≥ 0 doubles)
const C_GROUND = -1, C_NONE = -2, C_PERSON = -3;
const SOFT_KINDS: ReadonlySet<TargetKind> = new Set<TargetKind>(['car', 'truck', 'plane', 'heli', 'person', 'animal', 'creature', 'ship']);

// temps: shoot / fireRay (never the resolve temps: a ricochet ray is cast from inside a resolve)
const _d = new THREE.Vector3();
const _a = new THREE.Vector3();
const _o = new THREE.Vector3();
const _r = new THREE.Vector3();
const _u = new THREE.Vector3();
const _w = new THREE.Vector3();
// resolve temps (the DamageRequest points at them)
const _hp = new THREE.Vector3();
const _hn = new THREE.Vector3();
const _hd = new THREE.Vector3();
// fx temps
const _fv = new THREE.Vector3();
const _fp = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _hv = new THREE.Vector3();
const _c = new THREE.Color();
const _rt: RAPIER_T.Vector = { x: 0, y: 0, z: 0 };

interface Spark { x: number; y: number; z: number; dx: number; dy: number; dz: number; t0: number }

/**
 * X03 · GunCore: the one fire routine of every gun (X01 `mg`, `twinMg`, `minigun`, `heliGun`, P03's cannons for
 * their impacts / flashes, AI and turrets through fireFrom). Spread from a seeded sequence per weapon (films
 * reproduce), one reused ray per round + a person test (people have no colliders), the hit lands when the round
 * arrives (dist / 1 km/s) from a ring of 128 rounds in flight, then X01 `damage()` → D01 `apply({kind:'bullet',
 * collider…})` and our impact look by material (sparks on metal, dust + chips on stone, shards from glass and facade
 * windows, splashes, cloth puffs on people), bullet holes on static surfaces, RICOCHETS (grazing metal / stone: a
 * spark streak, a whine, 30 % fly on), BREACHES (3 s of fire on one spot of a wall punches it through), brass, muzzle
 * stars, smoke wisps, the night strobe. Zero allocations per shot (SoA ring, module temps, reused requests).
 */
export class GunCore implements GunHook {
  // ── the ring of rounds in flight (LOCAL coords) ──
  private readonly cap: number;
  private alive: Uint8Array;
  private flags: Uint8Array;
  private wi: Int16Array;
  private born: Float64Array;
  private arrive: Float32Array;
  private vis: Float32Array;
  private dist: Float32Array;
  private sx: Float32Array; private sy: Float32Array; private sz: Float32Array;
  private dx: Float32Array; private dy: Float32Array; private dz: Float32Array;
  private hx: Float32Array; private hy: Float32Array; private hz: Float32Array;
  private nx: Float32Array; private ny: Float32Array; private nz: Float32Array;
  /** Collider handle (bit-cast doubles: Float64Array), -1 ground, -2 nothing, -3 a person. */
  private col: Float64Array;
  private pref: Float64Array;
  private prag: Int32Array;
  private power: Float32Array;
  private dmgK: Float32Array;
  private hosts: (WeaponHost | null)[];
  private head = 0;
  live = 0;
  private resolving = 0;
  // ── per weapon (registry index) ──
  private rngs: (Rng | null)[] = [];
  private tracerN: number[] = [];
  private tokens: number[] = [];
  private tokenT: number[] = [];
  private smokeT: number[] = [];
  private sources: string[] = [];
  private strobeN = 0;
  // ── ricochet spark streaks ──
  private sparks: Spark[] = [];
  private sparkHead = 0;
  // ── tracer embers: where a tracer lands it glows for a moment (x y z t0, LOCAL) ──
  private embers = new Float32Array(32 * 4).fill(-99);
  private emberHead = 0;
  // ── breach spots: x y z acc t (LOCAL), collider ──
  private spots = new Float64Array(12 * 6).fill(0);
  private lastBreachToast = -99;
  // ── facade windows already burst (ABSOLUTE cell keys) ──
  private broken = new Float64Array(160).fill(-1);
  private brokenHead = 0;
  /** Flags of the round being resolved (no second ricochet). */
  private curFlags = 0;
  /** Gunfire scares people (personAlarm) and traffic (panic): rate limits, game time. */
  private alarmT = -9;
  private panicT = -9;
  private nearRef = new Float64Array(1);
  /** The best soft target near the aim ray (twin MG auto-aim), refreshed at softScanHz. */
  soft: WeaponTarget | null = null;
  private softT = 0;
  private softList: WeaponTarget[] = [];
  private req: DamageRequest = { position: _hp, radius: 0.4, impulse: 0, kind: 'bullet', source: '', dir: _hd, normal: _hn };
  private dIn: DamageInputLike = { position: _hp, radius: 0.4, impulse: 0, kind: 'bullet', source: '', damage: 0, push: false, legacyEvent: false };
  private splashO = { position: _fp, velocity: _fv, size: 0.3 };
  private chipO: { position: THREE.Vector3; velocity: THREE.Vector3; count: number; size: number; kind: 'panel' } = { position: _fp, velocity: _fv, count: 3, size: 0.05, kind: 'panel' };
  /** Logs for the agent / acceptance. */
  readonly stats = {
    rounds: 0, hits: 0, metal: 0, stone: 0, soft: 0, water: 0, people: 0, glassD06: 0, glassFallback: 0, windows: 0,
    ricochets: 0, carried: 0, breaches: 0, fxDropped: 0, holes: 0, applies: 0, appliesWithCollider: 0,
    last: { kind: '', collider: -1, source: '', dp: 0, material: '', target: '' },
  };

  constructor(
    private ctx: GameContext,
    private w: Weapons,
    private casings: Casings,
    private decals: Decals,
    private flash: MuzzleFlash,
    private models: GunModels,
    private sound: GunSound,
  ) {
    const cap = Math.max(16, GCFG.ringCap | 0);
    this.cap = cap;
    const f = () => new Float32Array(cap);
    this.alive = new Uint8Array(cap);
    this.flags = new Uint8Array(cap);
    this.wi = new Int16Array(cap);
    this.born = new Float64Array(cap);
    this.arrive = f();
    this.vis = f();
    this.dist = f();
    this.sx = f(); this.sy = f(); this.sz = f();
    this.dx = f(); this.dy = f(); this.dz = f();
    this.hx = f(); this.hy = f(); this.hz = f();
    this.nx = f(); this.ny = f(); this.nz = f();
    this.col = new Float64Array(cap);
    this.pref = new Float64Array(cap);
    this.prag = new Int32Array(cap);
    this.power = f();
    this.dmgK = f();
    this.hosts = new Array(cap).fill(null);
    for (let i = 0; i < 24; i++) this.sparks.push({ x: 0, y: 0, z: 0, dx: 0, dy: 0, dz: 1, t0: -9 });
  }

  // ───────────────────────────── per weapon ─────────────────────────────
  private rngOf(def: WeaponDef, wi: number): Rng {
    let r = wi >= 0 ? this.rngs[wi] : null;
    if (!r) {
      r = Rng.from(CONFIG.game.seed, hashString(def.id), 0x3a03);
      if (wi >= 0) this.rngs[wi] = r;
    }
    return r;
  }

  /** Restart every weapon's spread sequence (films: the same burst twice). */
  reseed(): void {
    this.rngs.length = 0;
    this.tracerN.length = 0;
  }

  private sourceOf(def: WeaponDef, wi: number): string {
    let s = wi >= 0 ? this.sources[wi] : undefined;
    if (s === undefined) {
      s = `weapons.${def.id}`;
      if (wi >= 0) this.sources[wi] = s;
    }
    return s;
  }

  /** Impact fx budget: ≤ fxPerS a second per weapon (the rest: a hole + damage only). */
  private token(wi: number, now: number): boolean {
    if (wi < 0) return true;
    const per = (GCFG.fxPerS as Record<string, number>)[(this.ctx.quality.level as string) ?? 'medium'] ?? 30;
    const last = this.tokenT[wi] ?? now;
    let t = Math.min(per, (this.tokens[wi] ?? per) + (now - last) * per);
    this.tokenT[wi] = now;
    if (t >= 1) {
      this.tokens[wi] = t - 1;
      return true;
    }
    this.tokens[wi] = t;
    this.stats.fxDropped++;
    return false;
  }

  // ───────────────────────────── GunHook ─────────────────────────────
  jitter(def: WeaponDef, d: THREE.Vector3): void {
    const a = def.fire.spreadRad;
    if (!(a > 0)) return;
    const rng = this.rngOf(def, weaponIndex(def));
    const ux = Math.abs(d.y) < 0.9 ? 0 : 1, uy = Math.abs(d.y) < 0.9 ? 1 : 0;
    _u.set(ux, uy, 0).cross(d).normalize();
    _w.crossVectors(d, _u);
    const r = Math.sqrt(rng.next()) * Math.tan(a);
    const t = rng.next() * Math.PI * 2;
    d.addScaledVector(_u, Math.cos(t) * r).addScaledVector(_w, Math.sin(t) * r).normalize();
  }

  shoot(def: WeaponDef, host: WeaponHost, _m: WeaponMount, muzzle: THREE.Vector3, dir: THREE.Vector3, power: number, target: WeaponTarget | null): void {
    const wi = weaponIndex(def);
    _d.copy(dir);
    const aa = def.gun?.autoAimDeg ?? 0;
    if (aa > 0) this.autoAim(_d, muzzle, aa, target);
    this.jitter(def, _d);
    this.fireRay(def, wi, host, muzzle, _d, def.projectile.range ?? 900, power, 1, 0, host.excludeBody ?? null);
  }

  /** Twin MG: bend the shot up to `deg` toward the target (lead by the round's flight time). */
  private autoAim(d: THREE.Vector3, from: THREE.Vector3, deg: number, target: WeaponTarget | null): void {
    const t = target ?? this.w.lock.target ?? this.soft;
    if (!t || !t.alive()) return;
    _a.copy(t.pos).sub(from);
    const dist = _a.length();
    if (dist < 3) return;
    _a.addScaledVector(t.vel, dist / Math.max(100, GCFG.roundSpeed)).normalize();
    const ang = d.angleTo(_a);
    const lim = deg * DEG;
    if (ang <= lim) d.copy(_a);
    else if (ang < lim * 3) d.lerp(_a, lim / ang).normalize();
  }

  /** One ray: the first collider / ground / person along it, queued to land when the round gets there. */
  private fireRay(def: WeaponDef, wi: number, host: WeaponHost | null, o: THREE.Vector3, d: THREE.Vector3, range: number, power: number, dmgK: number, flags: number, exclude: WeaponHost['excludeBody']): void {
    const w = this.w;
    // the slot first: an overflowing round lands now (its ricochet may cast a ray: the hit result below is shared)
    const i = this.alloc();
    const hit = w.hs.cast(o, d, range, exclude ?? null, true);
    let dist = hit ? hit.distance : range;
    this.wi[i] = wi;
    this.flags[i] = flags;
    this.power[i] = power;
    this.dmgK[i] = dmgK;
    this.hosts[i] = host;
    this.sx[i] = o.x; this.sy[i] = o.y; this.sz[i] = o.z;
    this.dx[i] = d.x; this.dy[i] = d.y; this.dz[i] = d.z;
    if (hit) {
      this.hx[i] = hit.point.x; this.hy[i] = hit.point.y; this.hz[i] = hit.point.z;
      this.nx[i] = hit.normal.x; this.ny[i] = hit.normal.y; this.nz[i] = hit.normal.z;
      this.col[i] = hit.collider >= 0 ? hit.collider : C_GROUND;
    } else this.col[i] = C_NONE;
    // people have no colliders: the first one along the ray before that
    const pr = this.ctx.npcs.personRay;
    if (pr && GCFG.personRange > 0) {
      const ph = pr.call(this.ctx.npcs, o, d, Math.min(dist, GCFG.personRange));
      if (ph && ph.distance < dist) {
        dist = ph.distance;
        this.hx[i] = ph.point.x; this.hy[i] = ph.point.y; this.hz[i] = ph.point.z;
        this.nx[i] = ph.normal.x; this.ny[i] = ph.normal.y; this.nz[i] = ph.normal.z;
        this.col[i] = C_PERSON;
        this.pref[i] = ph.ref;
        this.prag[i] = ph.ragdoll;
      }
    }
    this.dist[i] = dist;
    const speed = flags & F_RICO ? GCFG.ricochet.speed : Math.max(100, GCFG.roundSpeed);
    const vis = Math.max(speed, dist / Math.max(0.05, GCFG.maxDelay));
    this.vis[i] = vis;
    this.born[i] = w.clock;
    this.arrive[i] = dist / vis;
    if (!(flags & F_RICO) && wi >= 0) {
      const night = ((this.ctx.env?.nightFactor as number) ?? 0) > 0.45;
      const low = (this.ctx.quality.level as string) === 'low';
      const ne = def.gun?.nightTracerEvery;
      const every = night && ne ? (low ? Math.max(2, ne) : ne) : (def.projectile.tracerEvery ?? 3);
      const n = this.tracerN[wi] ?? 0;
      this.tracerN[wi] = n + 1;
      if (every > 0 && n % every === 0) this.flags[i] |= F_TRACER;
    }
    this.stats.rounds++;
  }

  /** A ring slot (the oldest one still flying lands its hit now; never while a hit is being resolved). */
  private alloc(): number {
    const i = this.head;
    this.head = (this.head + 1) % this.cap;
    if (this.alive[i]) {
      if (this.resolving) {
        this.alive[i] = 0;
        this.hosts[i] = null;
        this.live--;
      } else this.resolve(i);
    }
    this.alive[i] = 1;
    this.live++;
    return i;
  }

  muzzle(def: WeaponDef, host: WeaponHost, m: WeaponMount, muzzle: THREE.Vector3, dir: THREE.Vector3): void {
    const { ctx } = this;
    const w = this.w;
    const now = w.clock;
    const wi = weaponIndex(def);
    const g = def.gun;
    const cal = g?.calibre ?? ((def.hit.dp ?? 8) >= 12 ? 25 : (def.hit.dp ?? 8) >= 8 ? 20 : 12);
    const obj = host.object;
    obj.getWorldQuaternion(_q).invert();
    _a.copy(dir).applyQuaternion(_q);
    this.flash.add(obj, m.local, _a, cal * GCFG.flash.sizePerMm, now);
    if (wi >= 0 && now - (this.smokeT[wi] ?? -9) > GCFG.smokeEvery) {
      this.smokeT[wi] = now;
      ctx.fx.smoke(muzzle, 0.2);
    }
    // night: every n-th round strobes a pooled light (decay is a rate: ~80 ms)
    const nf = (ctx.env?.nightFactor as number) ?? 0;
    const se = GCFG.nightStrobeEvery;
    if (se > 0 && nf > 0.35 && this.strobeN++ % se === 0) ctx.fx.flash?.(muzzle.x, muzzle.y, muzzle.z, 2.2 + cal * 0.12, 28, 7 + cal * 0.25);
    this.models.shot(host, m);
    // brass: out of the side of the receiver, with the host's speed (jets throw theirs overboard)
    const cs = g?.casings ?? (host.kind === 'jet' || host.kind === 'plane' ? 'none' : 'right');
    if (cs !== 'none' && host.kind !== 'jet') {
      const car = host.kind === 'car' || host.kind === 'truck';
      const sx = car ? (m.local.x >= 0 ? 1 : -1) : cs === 'left' ? 1 : -1;
      const rnd = Math.random;
      if (cs === 'down') _a.set(sx * 0.3 * rnd(), -1.5 - rnd(), -0.5 - rnd() * 0.6);
      else _a.set(sx * (2.2 + rnd() * 1.4), 1.4 + rnd() * 1.2, -0.3 - rnd() * 0.9);
      obj.getWorldQuaternion(_q);
      _a.applyQuaternion(_q);
      host.velocity(_hv);
      _a.add(_hv);
      _o.copy(muzzle).addScaledVector(dir, car ? -0.5 : -0.42);
      this.casings.spawn(_o, _a, 38, cal / 7.6, car && this.models.isOn(obj) ? this.models.bounce : null);
    }
  }

  // ───────────────────────────── fixed step: landing hits ─────────────────────────────
  step(): void {
    if (this.live === 0) return;
    const now = this.w.clock;
    for (let i = 0; i < this.cap; i++) {
      if (!this.alive[i]) continue;
      if (now - this.born[i] >= this.arrive[i]) this.resolve(i);
    }
  }

  private resolve(i: number): void {
    const def = weaponAt(this.wi[i]);
    const host = this.hosts[i];
    this.alive[i] = 0;
    this.hosts[i] = null;
    this.live--;
    const col = this.col[i];
    if (!def || col === C_NONE) return;
    _hp.set(this.hx[i], this.hy[i], this.hz[i]);
    _hn.set(this.nx[i], this.ny[i], this.nz[i]);
    _hd.set(this.dx[i], this.dy[i], this.dz[i]);
    const k = this.power[i] * this.dmgK[i];
    if (this.flags[i] & F_TRACER) {
      const E = this.embers, o = this.emberHead * 4;
      E[o] = _hp.x + _hn.x * 0.06;
      E[o + 1] = _hp.y + _hn.y * 0.06;
      E[o + 2] = _hp.z + _hn.z * 0.06;
      E[o + 3] = this.w.clock;
      this.emberHead = (this.emberHead + 1) % 32;
    }
    this.resolving++;
    try {
      if (col === C_PERSON) {
        this.hitPerson(def, this.wi[i], this.pref[i], this.prag[i], k);
        return;
      }
      const req = this.req;
      req.position = _hp;
      req.normal = _hn;
      req.dir = _hd;
      req.radius = def.hit.radius;
      req.impulse = def.hit.impulse * k;
      req.kind = 'bullet';
      req.source = this.sourceOf(def, this.wi[i]);
      req.collider = col >= 0 ? col : undefined;
      req.dp = (def.hit.dp ?? 8) * k;
      this.curFlags = this.flags[i];
      this.w.damage(req, def, host, null);
    } finally {
      this.curFlags = 0;
      this.resolving--;
    }
  }

  /** A person on the ray: knocked over / shoved as a C03 ragdoll (no blood), npcHit, D01 at the point. */
  private hitPerson(def: WeaponDef, wi: number, ref: number, rag: number, k: number): void {
    const { ctx } = this;
    const sp = GCFG.personKick * Math.min(2, Math.max(0.5, (def.hit.impulse * k) / 600));
    // the people around them scatter, screaming (before the knock: a knocked person can't raise the alarm)
    const now = this.w.clock;
    if (rag < 0 && now - this.alarmT > 0.35 && ctx.npcs.personAlarm) {
      this.alarmT = now;
      ctx.npcs.personAlarm(ref);
    }
    const rd = ctx.ragdolls;
    if (rag >= 0 && rd?.alive(rag)) rd.throwAt(_hp, 0.7, _hd.x * sp, _hd.y * sp + 1.2, _hd.z * sp);
    else ctx.npcs.ragdollHit?.(_hp.x, _hp.y, _hp.z, 0.6, _hd.x * sp, Math.max(0, _hd.y) * sp + 0.8, _hd.z * sp);
    ctx.events.emit('npcHit', { position: _hp, speed: sp });
    const core = damageCore(ctx);
    if (core) {
      const D = this.dIn;
      D.position = _hp;
      D.radius = def.hit.radius;
      D.impulse = 0;
      D.kind = 'bullet';
      D.source = this.sourceOf(def, wi);
      D.damage = (def.hit.dp ?? 8) * k;
      D.dir = _hd;
      D.collider = undefined;
      core.apply(D);
    }
    if (this.token(wi, this.w.clock)) ctx.fx.dust(_hp, 0.22, 0xb8a89a);
    this.stats.people++;
    this.stats.hits++;
    ctx.events.emit('weaponHit', { weapon: def.id, position: _hp, kind: 'bullet', targetKind: 'person' });
  }

  // ───────────────────────────── impact look ─────────────────────────────
  impactFx(req: DamageRequest, def: WeaponDef | undefined, host: WeaponHost | null | undefined, tagKind: string | null, material: string | null): void {
    const { ctx } = this;
    const w = this.w;
    const now = w.clock;
    const p = req.position;
    const n = req.normal ?? UP;
    const d = req.dir ?? _a.copy(n).negate();
    const wi = def ? weaponIndex(def) : -1;
    const S = this.stats;
    S.hits++;
    S.applies++;
    if (req.collider !== undefined) S.appliesWithCollider++;
    S.last.kind = req.kind;
    S.last.collider = req.collider ?? -1;
    S.last.source = req.source;
    S.last.dp = Math.round((req.dp ?? def?.hit.dp ?? 8) * 10) / 10;
    const ground = req.collider === undefined;
    let kind = tagKind;
    let mat = material;
    let isStatic = true;
    let body: RAPIER_T.RigidBody | null = null;
    if (!ground) {
      try {
        const c = ctx.physics.world.getCollider(req.collider!);
        body = c?.parent() ?? null;
        isStatic = !body || body.isFixed();
      } catch {
        isStatic = false;
      }
    }
    const fxOk = this.token(wi, now);
    if (ground) {
      kind = 'ground';
      if (w.hs.waterAt(p.x, p.z)) mat = 'water';
      else if (fxOk) {
        try {
          mat = ctx.world.surfaceAt(p.x, p.z);
        } catch {
          mat = 'asphalt';
        }
      } else mat = 'asphalt';
    }
    const dh = !ground ? (damageCore(ctx)?.byCollider?.(req.collider!) as { spec?: { material?: string } } | null | undefined) : null;
    const dmat = dh?.spec?.material ?? null;
    S.last.material = dmat ?? mat ?? '';
    S.last.target = kind ?? '';
    if (mat === 'water' || kind === 'water') {
      S.water++;
      if (fxOk) {
        _fp.copy(p);
        _fv.copy(d).multiplyScalar(30);
        _fv.y = -Math.abs(_fv.y) - 10;
        this.splashO.size = 0.3 * Math.max(1, (def?.gun?.calibre ?? 7.6) / 7.6) ** 0.5;
        ctx.fx.splash?.(this.splashO);
      }
      return;
    }
    const flesh = mat === 'flesh' || kind === 'npc' || dmat === 'flesh';
    const glass = mat === 'glass' || dmat === 'glass' || dmat === 'crystal' || dmat === 'ice';
    const metal = !glass && (mat === 'metal' || dmat === 'metal' || kind === 'plane' || kind === 'parkedCar' || kind === 'player' || kind === 'wreck' || kind === 'debris');
    const stone = !metal && !glass && !flesh && (mat === 'concrete' || mat === 'asphalt' || mat === 'rock' || mat === 'gravel'
      || dmat === 'concrete' || dmat === 'stone' || dmat === 'brick' || kind === 'building' || kind === 'road');
    // facade windows: wall hits on buildings burst a window cell the first time (shards, a crack star after)
    let win = 0;
    if (!glass && kind === 'building' && isStatic && Math.abs(n.y) < 0.35) win = this.windowCell(p, n, dmat);
    const onGlass = glass || win > 0;
    if (fxOk) {
      if (flesh) ctx.fx.dust(p, 0.22, 0xb8a89a);
      else if (onGlass) {
        if (win === 1) {
          S.windows++;
          ctx.fx.glassShards(p, 10);
          ctx.events.emit('glassBreak', { position: p, shattered: true });
        } else if (glass) {
          if (dmat === 'glass' || dmat === 'crystal' || dmat === 'ice') S.glassD06++;
          else S.glassFallback++;
          ctx.fx.glassShards(p, 6);
        } else ctx.fx.dust(p, 0.12, 0xc8c2b8);
        ctx.fx.sparks(p, n, 0.12);
      } else if (metal) {
        S.metal++;
        let iv: THREE.Vector3 | undefined;
        if (body && !isStatic) {
          try {
            const lv = body.linvel(_rt);
            iv = _fv.set(lv.x, lv.y, lv.z);
          } catch {
            iv = undefined;
          }
        }
        (ctx.fx.sparks as (p: THREE.Vector3, n: THREE.Vector3, k: number, v?: THREE.Vector3) => void).call(ctx.fx, p, n, 0.6, iv);
      } else {
        if (stone) S.stone++;
        else S.soft++;
        const c = mat === 'grass' || mat === 'foliage' ? 0x8a8a5a : mat === 'sand' ? 0xe6d3a8 : mat === 'snow' ? 0xf4f6f8 : mat === 'dirt' ? 0x8b6b4a : mat === 'wood' ? 0x9a7650 : 0xc8c2b8;
        ctx.fx.dust(p, 0.3, c);
        if (stone) {
          _fp.copy(p);
          _fv.copy(n).multiplyScalar(5).addScaledVector(d, -1.5);
          this.chipO.count = 3;
          this.chipO.size = 0.05;
          ctx.fx.debrisBurst?.(this.chipO);
          ctx.fx.sparks(p, n, 0.1);
        }
      }
      w.sound.impact(p, metal);
    }
    // gunfire scares: the nearest person within 9 m bolts (everyone around scatters), traffic brakes and swerves
    if (now - this.alarmT > 0.5) {
      const np = ctx.npcs;
      if (np.peopleNear && np.personAlarm && np.peopleNear(p.x, p.z, 9, 1, this.nearRef) > 0) {
        this.alarmT = now;
        np.personAlarm(this.nearRef[0]);
      }
    }
    const tr = ctx.features.traffic;
    if (tr) {
      if (now - this.panicT > 0.25) {
        this.panicT = now;
        tr.panic(p, 24);
      }
      // TODO(R04): bullets wear traffic cars down (tankers leak at 0.6, then go up): T5 adds TrafficApi.shoot (asked)
      if (!ground && kind === 'parkedCar') (tr as { shoot?: (col: number, dp: number, at: THREE.Vector3, dir: THREE.Vector3) => void }).shoot?.(req.collider!, req.dp ?? def?.hit.dp ?? 8, p, d);
    }
    // bullet holes on static surfaces (walls, roads, the ground, rock): a crack star in glass
    if (isStatic && !flesh && def) {
      const cal = def.gun?.calibre ?? 12;
      this.decals.add(p, n, d, 0.07 + cal * 0.02, onGlass ? 1 : 0, now);
      S.holes++;
    }
    // ricochets: grazing metal / stone (never twice)
    if ((metal || stone) && def && !(this.curFlags & F_RICO)) {
      const cosI = -(d.x * n.x + d.y * n.y + d.z * n.z);
      if (cosI > 0.005 && cosI < Math.sin(GCFG.ricochet.grazeDeg * DEG)) this.ricochet(def, wi, host ?? null, p, n, d, req.impulse / Math.max(1, def.hit.impulse));
    }
    // breaches: sustained fire on one spot of a wall
    if (stone && isStatic && !ground && def && win !== 1 && (kind === 'building' || kind === 'staticProp' || kind === 'misc' || dmat !== null)) this.breachAt(def, p, n, d, req.collider!);
  }

  /** 0 = wall / pillar, 1 = a window that bursts now, 2 = a window already broken (deterministic per facade cell). */
  private windowCell(p: THREE.Vector3, n: THREE.Vector3, dmat: string | null): number {
    const W = GCFG.windows;
    const o = this.ctx.origin.offset;
    let gy = 0;
    try {
      gy = this.ctx.world.groundHeightAt(p.x, p.z);
      if (!Number.isFinite(gy)) gy = 0;
    } catch {
      gy = 0;
    }
    if (p.y - gy < W.minY) return 0;
    const hl = Math.sqrt(n.x * n.x + n.z * n.z) || 1;
    const nx = n.x / hl, nz = n.z / hl;
    const ax = p.x + o.x, az = p.z + o.z;
    const along = ax * -nz + az * nx;
    const plane = Math.floor((ax * nx + az * nz) / 3);
    const side = Math.round(Math.atan2(nx, nz) / (Math.PI / 2)) & 3;
    const key = hash32(Math.floor(along / W.colW), Math.floor((p.y - gy) / W.floorH), side, plane);
    const chance = dmat === 'glass' ? W.glass : dmat === 'brick' ? W.brick : W.other;
    if ((key & 1023) / 1024 >= chance) return 0;
    const B = this.broken;
    for (let i = 0; i < B.length; i++) if (B[i] === key) return 2;
    B[this.brokenHead] = key;
    this.brokenHead = (this.brokenHead + 1) % B.length;
    return 1;
  }

  /** The round skips off: a spark streak + fan along the reflection, the whine, 30 % fly on (half damage). */
  private ricochet(def: WeaponDef, wi: number, host: WeaponHost | null, p: THREE.Vector3, n: THREE.Vector3, d: THREE.Vector3, power: number): void {
    const R = GCFG.ricochet;
    const rng = this.rngOf(def, wi);
    _r.copy(d).addScaledVector(n, -2 * d.dot(n));
    // ±jitter, and keep it off the surface
    const j = R.jitterDeg * DEG;
    _u.set(rng.next() - 0.5, rng.next() - 0.5, rng.next() - 0.5).multiplyScalar(2 * Math.tan(j));
    _r.add(_u).normalize();
    if (_r.dot(n) < 0.03) _r.addScaledVector(n, 0.05 - _r.dot(n)).normalize();
    const s = this.sparks[this.sparkHead];
    this.sparkHead = (this.sparkHead + 1) % this.sparks.length;
    s.x = p.x; s.y = p.y; s.z = p.z;
    s.dx = _r.x; s.dy = _r.y; s.dz = _r.z;
    s.t0 = this.w.clock;
    this.ctx.fx.sparks(p, _r, 0.8);
    this.sound.whine(p);
    this.ctx.events.emit('weaponHit', { weapon: def.id, position: p, kind: 'ricochet', targetKind: null });
    this.stats.ricochets++;
    if (rng.next() < R.continueP) {
      _o.copy(p).addScaledVector(n, 0.05);
      this.fireRay(def, wi, host, _o, _r, R.range, Math.max(0.1, power), R.dmgK, F_RICO, null);
      this.stats.carried++;
    }
  }

  /** Sustained fire on one spot (≤ radius m) adds up seconds of fire; past `seconds` the wall gives way there. */
  private breachAt(def: WeaponDef, p: THREE.Vector3, n: THREE.Vector3, d: THREE.Vector3, col: number): void {
    const B = GCFG.breach;
    const now = this.w.clock;
    const S = this.spots;
    const r2 = B.radius * B.radius;
    let j = -1;
    let oldest = Infinity, oi = 0;
    for (let k = 0; k < 12; k++) {
      const o = k * 6;
      const dx = S[o] - p.x, dy = S[o + 1] - p.y, dz = S[o + 2] - p.z;
      if (S[o + 3] > 0 && dx * dx + dy * dy + dz * dz < r2) {
        j = k;
        break;
      }
      if (S[o + 4] < oldest) {
        oldest = S[o + 4];
        oi = k;
      }
    }
    if (j < 0) {
      j = oi;
      const o = j * 6;
      S[o] = p.x; S[o + 1] = p.y; S[o + 2] = p.z; S[o + 3] = 0; S[o + 4] = now;
    }
    const o = j * 6;
    const acc = Math.max(0, S[o + 3] - (now - S[o + 4]) * B.decay) + 1 / Math.max(1, def.fire.rate);
    // the spot drifts with the stream (a sweep carves a line, not one dot)
    S[o] += (p.x - S[o]) * 0.15;
    S[o + 1] += (p.y - S[o + 1]) * 0.15;
    S[o + 2] += (p.z - S[o + 2]) * 0.15;
    S[o + 3] = acc;
    S[o + 4] = now;
    S[o + 5] = col;
    if (acc < B.seconds) return;
    S[o + 3] = 0;
    this.breach(def, _fp.set(S[o], S[o + 1], S[o + 2]), n, d, col);
  }

  private breach(def: WeaponDef, c: THREE.Vector3, n: THREE.Vector3, d: THREE.Vector3, col: number): void {
    const { ctx } = this;
    const B = GCFG.breach;
    const core = damageCore(ctx);
    if (core) {
      const D = this.dIn;
      D.position = c;
      D.radius = B.breachR;
      D.impulse = 4;
      D.kind = 'impact';
      D.source = 'weapons.breach';
      D.damage = B.dp;
      D.dir = d;
      D.collider = col >= 0 ? col : undefined;
      core.apply(D);
    }
    ctx.fx.dust(c, 1.3, 0xc8c2b8);
    ctx.fx.smoke(c, 0.5);
    ctx.fx.sparks(c, n, 0.6);
    _fv.copy(d).multiplyScalar(7).addScaledVector(n, -1);
    this.chipO.count = 16;
    this.chipO.size = 0.16;
    const keep = this.chipO.position;
    this.chipO.position = c;
    ctx.fx.debrisBurst?.(this.chipO);
    this.chipO.position = keep;
    try {
      (ctx.damage as { debris?: { burst(c: THREE.Vector3, o: { count: number; size: number; look: 'concrete'; speed: number }): number } } | undefined)?.debris?.burst(c, { count: 5, size: 0.22, look: 'concrete', speed: 6 });
    } catch {
      /* debris pool full / off */
    }
    this.decals.removeNear(c, B.breachR * 0.9);
    this.sound.crunch(c);
    const camD = ctx.engine.camera.position.distanceTo(c);
    if (camD < 70) ctx.cameraRig.shake(0.18 * (1 - camD / 70) + 0.04, 0.3);
    if (this.w.clock - this.lastBreachToast > 6) {
      this.lastBreachToast = this.w.clock;
      ctx.events.emit('toast', { text: '🧱 BREACH: the wall gave way', ms: 1400 });
    }
    ctx.events.emit('guns.breach', { position: c, weapon: def.id });
    this.stats.breaches++;
  }

  // ───────────────────────────── soft target (twin MG) ─────────────────────────────
  /** The target nearest the aim ray (within 2.5× the weapon's auto-aim cone), at softScanHz. */
  scanSoft(realDt: number, def: WeaponDef | null): void {
    const deg = def?.gun?.autoAimDeg ?? 0;
    if (!(deg > 0) || !this.w.armed) {
      this.soft = null;
      return;
    }
    this.softT -= realDt;
    if (this.softT > 0) {
      if (this.soft && !this.soft.alive()) this.soft = null;
      this.soft?.refresh?.();
      return;
    }
    this.softT = 1 / Math.max(1, GCFG.softScanHz);
    const w = this.w;
    _o.copy(w.aimOrigin).addScaledVector(w.aimDir, 150);
    const list = w.targets(_o, 320, this.softList);
    const lim = Math.cos(deg * 2.5 * DEG);
    let best: WeaponTarget | null = null;
    let bc = lim;
    for (let k = 0; k < list.length; k++) {
      const t = list[k];
      if (!SOFT_KINDS.has(t.kind) || t.key === 'player' || !t.alive()) continue;
      _a.copy(t.pos).sub(w.aimOrigin);
      const dd = _a.length();
      if (dd < 4 || dd > 900) continue;
      const c = _a.dot(w.aimDir) / dd;
      if (c > bc) {
        bc = c;
        best = t;
      }
    }
    this.soft = best;
    list.length = 0;
  }

  // ───────────────────────────── render ─────────────────────────────
  render(T: Parameters<GunHook['render']>[0], now: number, _alpha: number, night: number): void {
    const boost = 1 + 0.6 * night;
    const tl = GCFG.tracerLen, tw = GCFG.tracerWidth;
    for (let i = 0; i < this.cap; i++) {
      if (!this.alive[i]) continue;
      const f = this.flags[i];
      if (!(f & (F_TRACER | F_RICO))) continue;
      const s = Math.min(this.dist[i], (now - this.born[i]) * this.vis[i]);
      if (!(s > 0.05)) continue;
      const hx = this.sx[i] + this.dx[i] * s, hy = this.sy[i] + this.dy[i] * s, hz = this.sz[i] + this.dz[i] * s;
      if (f & F_RICO) {
        T.streak(hx, hy, hz, this.dx[i], this.dy[i], this.dz[i], Math.min(3.5, s), 0.08, 2.8 * boost, 1.7 * boost, 0.7 * boost);
        continue;
      }
      const def = weaponAt(this.wi[i]);
      _c.setHex(def?.color ?? 0xffe9b0);
      const cal = def?.gun?.calibre ?? 7.6;
      const wd = tw * Math.sqrt(cal / 7.6);
      T.streak(hx, hy, hz, this.dx[i], this.dy[i], this.dz[i], Math.min(tl, s), wd, _c.r * 2.2 * boost, _c.g * 2 * boost, _c.b * 1.8 * boost);
    }
    // tracer embers: a hot point where each tracer landed (0.45 s; brighter after dark)
    const E = this.embers;
    for (let k = 0; k < 32; k++) {
      const o = k * 4;
      const age = now - E[o + 3];
      if (age < 0 || age > 0.45) continue;
      const f = 1 - age / 0.45;
      const b = (0.5 + 0.9 * night) * f;
      T.sprite(E[o], E[o + 1], E[o + 2], 0.18 + 0.32 * f, 2.6 * b, 1.3 * b, 0.4 * b, E[o + 3] * 7);
    }
    // ricochet flashes: a short white-hot streak leaving the surface + a pop
    for (const sp of this.sparks) {
      const age = now - sp.t0;
      if (age < 0 || age > 0.14) continue;
      const k = 1 - age / 0.14;
      const run = age * 90;
      T.streak(sp.x + sp.dx * (run + 2.2), sp.y + sp.dy * (run + 2.2), sp.z + sp.dz * (run + 2.2), sp.dx, sp.dy, sp.dz, 2.2 * k + 0.4, 0.07, 3 * k, 2.1 * k, 1 * k);
      if (age < 0.05) T.sprite(sp.x, sp.y, sp.z, 0.7 * k, 2.6 * k, 2 * k, 1.2 * k, sp.t0 * 13);
    }
  }

  hasModel(host: WeaponHost): boolean {
    return this.models.hasModel(host);
  }

  clear(): void {
    this.alive.fill(0);
    this.hosts.fill(null);
    this.live = 0;
    for (const s of this.sparks) s.t0 = -9;
    this.embers.fill(-99);
    this.spots.fill(0);
    this.flash.clear();
    this.soft = null;
  }

  shift(dx: number, dz: number): void {
    for (let i = 0; i < this.cap; i++) {
      if (!this.alive[i]) continue;
      this.sx[i] -= dx;
      this.sz[i] -= dz;
      this.hx[i] -= dx;
      this.hz[i] -= dz;
    }
    for (const s of this.sparks) {
      s.x -= dx;
      s.z -= dz;
    }
    for (let k = 0; k < 32; k++) {
      this.embers[k * 4] -= dx;
      this.embers[k * 4 + 2] -= dz;
    }
    for (let k = 0; k < 12; k++) {
      this.spots[k * 6] -= dx;
      this.spots[k * 6 + 2] -= dz;
    }
  }
}
