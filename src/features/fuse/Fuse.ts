import * as THREE from 'three';
import { reportError } from '../../core/debugOverlay';
import { G, groups, RAPIER } from '../../core/Physics';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import type { HostKind, WeaponDef, WeaponHost } from '../weapons/types';
import { Burn } from './Burn';
import { FUSE } from './config';
import { ADVANCE, glyph, textLength } from './font';
import { Render } from './Render';
import { FuseSound } from './sound';
import { CAP, F_LIVE, Store } from './Store';
import { KIND_LABELS, KIND_NAMES, type CordKind, type FuseStats, type IFuse } from './types';

export const WEAPON_IDS = ['fuse.det', 'fuse.slow', 'fuse.thermite'] as const;
const HOSTS: HostKind[] = ['foot', 'hero', 'car', 'truck', 'heli', 'plane', 'jet', 'ship'];
const ICONS = ['🧨', '🎇', '🔥'];
const WORLD_RAY = groups(G.ALL, G.WORLD);
const AIR: Partial<Record<HostKind, true>> = { hero: true, plane: true, jet: true, heli: true, ship: true };

interface WeaponsLike {
  current?: WeaponDef | null;
  host?: WeaponHost | null;
  armed?: boolean;
  fireHeld?: () => boolean;
  altHeld?: () => boolean;
  registerWeapon(def: WeaponDef): void;
  select(id: string): boolean;
}

export const FUSE_DOC =
  'fuse <det|slow|thermite> (select the cord) · fuse lay on|off · fuse knot · fuse light [near|both|all] · fuse cut · ' +
  'fuse write "<text>" [here|<place>] [size <m>] [kind <det|slow|thermite>] · fuse ring [here|<place>] [radius <m>] [kind <k>] · ' +
  'fuse refill · fuse clear · fuse status';

const _src = new THREE.Vector3();
const _nrm = new THREE.Vector3();
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _up = new THREE.Vector3();
const _fw = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _ends = new Int32Array(512);

/**
 * T6-N12 · Fuse: the system (feature 'fuse', `ctx.features.fuse`). Laying (the source point per host kind projected
 * onto the surface, catch-up interpolation, spool), the three X01 weapons and their FIRE hold / tap + ALT tap / double
 * / hold parsing, lighting (+ the overhead director cut), `write` / `ring`, commands, state.
 */
export class FuseSystem implements FeatureSystem, IFuse {
  readonly name = 'fuse';
  readonly store = new Store();
  readonly render: Render;
  readonly sound: FuseSound;
  readonly burn: Burn;
  kind: CordKind = 0;
  private readonly spoolM = new Float32Array([FUSE.spool, FUSE.spool, FUSE.spool]);
  private latch = false;
  private handLay = false;
  laying = false;
  private li = -1;
  /** The last laid point (LOCAL) + validity. */
  private lx = 0;
  private ly = 0;
  private lz = 0;
  private lastOk = false;
  private newLineNext = true;
  private fireT = 0;
  private firePrev = false;
  private altPrev = false;
  private altT = 0;
  private cutDone = false;
  private lastAltTap = -9;
  private lastLitLine = -1;
  private registered = false;
  private ray: RAPIER.Ray | null = null;
  private emptyToastT = -9;
  private counterStr = '';
  private counterKey = -1;
  private sparkProxy: THREE.Object3D | null = null;
  private chaseT = -1;
  private layRate = 0;
  private offs: (() => void)[] = [];

  constructor(private ctx: GameContext) {
    this.render = new Render(ctx, this.store);
    this.sound = new FuseSound(ctx);
    this.burn = new Burn(ctx, this.store, this.render, this.sound);
    this.store.view = this.render;
  }

  // ───────────────────────────── lifecycle ─────────────────────────────

  init(): void {
    const ctx = this.ctx;
    this.render.init();
    this.applyQuality();
    try {
      warmMaterials(ctx, this.render.warmItems());
    } catch {
      /* warm */
    }
    this.sparkProxy = new THREE.Object3D();
    this.sparkProxy.name = 'fuse-spark';
    this.sparkProxy.userData.owner = 'fuse';
    ctx.engine.scene.add(this.sparkProxy);
    const ev = ctx.events;
    this.offs.push(
      ev.on('originShift', ({ delta }) => {
        this.store.shift(delta.x, delta.z);
        this.burn.shift(delta.x, delta.z);
        this.lx -= delta.x;
        this.lz -= delta.z;
      }),
      ev.on('qualityChanged', () => this.applyQuality()),
      ev.on('carReset', () => this.refill()),
      ev.on('physicsBudget.cleanup', () => this.render.clearChar()),
      ev.on('craters.added', (e) => {
        if (e.kind === 'crater') this.gap(e.position.x, e.position.z, e.radius);
      }),
    );
    this.register();
  }

  private applyQuality(): void {
    const phone = this.ctx.quality.level === 'low';
    this.store.cap = Math.min(CAP, phone ? FUSE.maxSamplesPhone : FUSE.maxSamples);
  }

  private get weapons(): WeaponsLike | null {
    return (this.ctx.weapons as unknown as WeaponsLike | undefined) ?? null;
  }

  private register(): void {
    if (this.registered) return;
    const w = this.weapons;
    if (!w) return;
    this.registered = true;
    const blurbs = [
      'Detcord: hold FIRE to lay red-and-white cord behind you, tap FIRE for a knot charge, ALT lights the nearest end (double = both ends, hold = cut). The flame runs at 400 m/s and the whole line goes up: a trench of craters and a 20 m curtain of dirt.',
      'Slow fuse: the spark crawls at 14 m/s with a crackling sparkler, lighting grass and roofs; every knot on the way is a big bang. Race it.',
      'Thermite: crawls at 5 m/s at 2 500 °C, melts a glowing trench, cuts parked cars in half and drops the building columns it crosses.',
    ];
    for (let k = 0; k < 3; k++) {
      const def: WeaponDef = {
        id: WEAPON_IDS[k], name: `Fuse · ${KIND_LABELS[k]}`, icon: ICONS[k], hosts: HOSTS, category: 'explosive',
        fire: { mode: 'semi', rate: 8, spreadRad: 0 },
        alt: 'mark', mag: 9999, reloadS: 0.1,
        projectile: { kind: 'hitscan', speed: 3000, life: 0.05, tracerEvery: 0, range: 5 },
        hit: { kind: 'explosion', radius: 1, impulse: 0, fx: 'none' },
        aim: 'camera', color: k === 0 ? 0xe0262b : k === 1 ? 0x3a3633 : 0xff8a2a, sound: 'none',
        blurb: blurbs[k],
        custom: () => {
          /* FIRE is parsed by the fuse itself (hold = lay, tap = knot) */
        },
        altText: () => 'LIGHT',
        counter: () => this.counter(k as CordKind),
      };
      try {
        w.registerWeapon(def);
      } catch (err) {
        reportError('[fuse] weapon registration failed', err);
      }
    }
  }

  private counter(k: CordKind): string {
    const m = this.spoolM[k];
    const key = k * 100000 + Math.round(m / 100);
    if (key !== this.counterKey) {
      this.counterKey = key;
      this.counterStr = `CORD ${(m / 1000).toFixed(1)} km`;
    }
    return this.counterStr;
  }

  selectKind(k: CordKind): boolean {
    this.kind = k;
    try {
      return !!this.weapons?.select(WEAPON_IDS[k]);
    } catch {
      return false;
    }
  }

  private weaponKind(): CordKind | null {
    const w = this.weapons;
    const id = w?.current?.id;
    if (!id || w?.armed === false) return null;
    const k = WEAPON_IDS.indexOf(id as (typeof WEAPON_IDS)[number]);
    return k < 0 ? null : (k as CordKind);
  }

  update(dt: number): void {
    if (!this.registered) this.register();
    const realDt = this.ctx.engine.realDt;
    try {
      this.controls(realDt);
      this.layUpdate(realDt);
    } catch (err) {
      reportError('[fuse] laying failed', err);
    }
    this.burn.update(dt, realDt);
    this.render.update(this.ctx.engine.time);
    // spool refill while not laying
    if (!this.laying) {
      for (let k = 0; k < 3; k++) this.spoolM[k] = Math.min(FUSE.spool, this.spoolM[k] + FUSE.refillRate * realDt);
    }
    // the chase shot rides the lead spark
    const px = this.sparkProxy;
    if (px && this.burn.lead(_a)) px.position.copy(_a);
    if (this.chaseT >= 0) {
      this.chaseT -= realDt;
      if (this.chaseT < 0 && this.burn.fronts > 0 && px) {
        try {
          this.ctx.features.director?.request({ position: px.position.clone(), kind: 'fuse.chase', prefer: 'track', subject: px, duration: 5, score: 2.2 });
        } catch {
          /* F03 */
        }
      }
    }
    // sound
    const cam = this.ctx.engine.camera.position;
    let slow = 0, therm = 0;
    if (this.burn.fronts > 0) {
      const d = this.burn.lead(_b) ? cam.distanceTo(_b) : 500;
      const near = 1 / (1 + d / 60);
      slow = this.burn.perKind[1] > 0 ? near : 0;
      therm = this.burn.perKind[2] > 0 ? near : 0;
    }
    this.sound.frame(this.laying ? Math.min(1, 0.3 + this.layRate / 40) : 0, slow, therm);
  }

  // ───────────────────────────── controls ─────────────────────────────

  private controls(realDt: number): void {
    const w = this.weapons;
    const wk = this.weaponKind();
    if (wk === null || !w) {
      this.handLay = false;
      this.firePrev = this.altPrev = false;
      this.fireT = 0;
      return;
    }
    if (wk !== this.kind) {
      this.kind = wk;
      this.newLineNext = true;
    }
    const fire = !!w.fireHeld?.();
    if (fire) {
      this.fireT += realDt;
      if (this.fireT >= FUSE.tapS) this.handLay = true;
    } else if (this.firePrev) {
      if (this.fireT < FUSE.tapS) this.knot();
      this.fireT = 0;
      this.handLay = false;
    }
    this.firePrev = fire;
    const alt = !!w.altHeld?.();
    if (alt) {
      if (!this.altPrev) {
        this.altT = 0;
        this.cutDone = false;
      }
      this.altT += realDt;
      if (this.altT >= FUSE.cutHoldS && !this.cutDone) {
        this.cutDone = true;
        this.cut();
        this.ctx.events.emit('toast', { text: '✂️ cord cut: the next FIRE starts a new line', ms: 1600 });
      }
    } else if (this.altPrev && !this.cutDone) {
      const now = this.ctx.engine.time;
      if (now - this.lastAltTap < FUSE.doubleS) {
        this.lightOtherEnd();
        this.lastAltTap = -9;
      } else {
        this.light('near');
        this.lastAltTap = now;
      }
    }
    this.altPrev = alt;
  }

  // ───────────────────────────── laying ─────────────────────────────

  /** The source point (LOCAL) projected onto the surface below it + the surface normal. False = nothing to lay on. */
  private source(out: THREE.Vector3, nrm: THREE.Vector3): boolean {
    const ctx = this.ctx;
    const host = this.weapons?.host ?? null;
    let kind: HostKind | null = host?.kind ?? null;
    if (host) {
      const o = host.object;
      o.updateWorldMatrix(true, false);
      o.getWorldQuaternion(_q);
      _up.set(0, 1, 0).applyQuaternion(_q);
      _fw.set(0, 0, 1).applyQuaternion(_q);
      o.getWorldPosition(out);
      if (kind === 'car' || kind === 'truck') {
        const back = kind === 'truck' ? 3.2 : 1.35;
        out.addScaledVector(_fw, -back).addScaledVector(_up, 0.9);
        // on a wall (Clingtread) the ray follows the car's own down
        const wall = _up.y < 0.85;
        if (!wall) _up.set(0, 1, 0);
        return this.project(out, _up, 4, nrm, wall);
      }
      if (kind === 'foot') {
        _fw.y = 0;
        if (_fw.lengthSq() > 1e-6) _fw.normalize();
        out.addScaledVector(_fw, 0.45);
        out.y += 1;
        return this.project(out, _up.set(0, 1, 0), 3.5, nrm, false);
      }
    } else {
      const f = ctx.control?.active?.focus;
      if (!f) return false;
      out.copy(f);
      kind = 'hero';
    }
    if (kind && AIR[kind]) {
      out.y -= 1.5;
      if (!this.project(out, _up.set(0, 1, 0), FUSE.dropReach, nrm, false)) return false;
      // ships lay on the shore only
      try {
        if (ctx.world.isDeepWater(out.x, out.z)) return false;
      } catch {
        /* world */
      }
      return true;
    }
    out.y += 1;
    return this.project(out, _up.set(0, 1, 0), 4, nrm, false);
  }

  /** Ray from p along −up (max m) to the first static surface; p becomes the hit (+ lift), nrm its normal. */
  private project(p: THREE.Vector3, up: THREE.Vector3, max: number, nrm: THREE.Vector3, strict: boolean): boolean {
    const ctx = this.ctx;
    if (!this.ray) this.ray = new RAPIER.Ray({ x: 0, y: 0, z: 0 }, { x: 0, y: -1, z: 0 });
    const r = this.ray;
    r.origin.x = p.x;
    r.origin.y = p.y;
    r.origin.z = p.z;
    r.dir.x = -up.x;
    r.dir.y = -up.y;
    r.dir.z = -up.z;
    let hit: RAPIER.RayColliderIntersection | null = null;
    try {
      hit = ctx.physics.world.castRayAndGetNormal(r, max, true, undefined, WORLD_RAY, undefined, this.weapons?.host?.excludeBody ?? undefined);
    } catch {
      hit = null;
    }
    if (hit) {
      const t = hit.timeOfImpact;
      p.x -= up.x * t;
      p.y -= up.y * t;
      p.z -= up.z * t;
      nrm.set(hit.normal.x, hit.normal.y, hit.normal.z);
      if (nrm.lengthSq() < 0.5) nrm.copy(up);
      nrm.normalize();
      p.addScaledVector(nrm, FUSE.lift);
      return true;
    }
    if (strict) return false;
    // the analytic ground (colliders not streamed yet, far drops)
    let g = NaN;
    try {
      g = ctx.world.groundHeightAt(p.x, p.z);
    } catch {
      g = NaN;
    }
    if (!Number.isFinite(g) || p.y - g > max || p.y < g - 2) return false;
    p.y = g + FUSE.lift;
    nrm.set(0, 1, 0);
    return true;
  }

  private layUpdate(realDt: number): void {
    const want = this.latch || this.handLay;
    if (!want) {
      if (this.laying) {
        this.laying = false;
        this.newLineNext = true;
      }
      this.layRate = 0;
      return;
    }
    const k = this.kind;
    if (this.spoolM[k] <= 0) {
      const now = this.ctx.engine.time;
      if (now - this.emptyToastT > 3) {
        this.emptyToastT = now;
        this.ctx.events.emit('toast', { text: '🧵 spool empty: it refills while you stop laying', ms: 1800 });
      }
      this.laying = false;
      return;
    }
    if (!this.source(_src, _nrm)) {
      // over water / nothing below: a gap, the next point starts a new line
      this.newLineNext = true;
      return;
    }
    const S = this.store;
    let L = this.li >= 0 ? S.lines[this.li] : null;
    const resume = !!L && L.used && L.tail >= 0 && L.kind === k && this.lastOk && (_src.x - this.lx) ** 2 + (_src.z - this.lz) ** 2 < 9;
    if (this.newLineNext && !resume) L = null;
    if (!L || !L.used || L.tail < 0 || L.kind !== k) {
      // a new line (the oldest hand line goes when over the cap)
      const cap = this.ctx.quality.level === 'low' ? FUSE.maxLinesPhone : FUSE.maxLines;
      while (S.handLines() >= cap) {
        const old = S.oldestHand();
        if (old < 0) break;
        S.removeLine(old);
      }
      this.li = S.newLine(k, true, this.ctx.engine.time);
      if (this.li < 0) return;
      L = S.lines[this.li];
      const i = S.append(this.li, _src.x, _src.y, _src.z, _nrm.x, _nrm.y, _nrm.z, false);
      if (i < 0) return;
      this.lx = _src.x;
      this.ly = _src.y;
      this.lz = _src.z;
      this.lastOk = true;
      this.newLineNext = false;
      this.laying = true;
      this.sound.clack();
      return;
    }
    this.newLineNext = false;
    this.laying = true;
    const dx = _src.x - this.lx, dy = _src.y - this.ly, dz = _src.z - this.lz;
    const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
    this.layRate = d / Math.max(1e-3, realDt);
    const sp = Math.max(0.2, FUSE.spacing);
    if (d < sp) return;
    if (d > FUSE.teleportGap) {
      // teleported: a new line from here
      this.newLineNext = true;
      this.lastOk = false;
      return;
    }
    const n = Math.min(Math.max(1, FUSE.catchUpMax), Math.floor(d / sp));
    const ax = this.lx, ay = this.ly, az = this.lz;
    for (let m = 1; m <= n; m++) {
      const t = m / n;
      _a.set(ax + dx * t, ay + dy * t, az + dz * t);
      _b.copy(_nrm);
      if (m < n && d > sp * 2) {
        // fast hosts: the in-between points are projected too
        _a.addScaledVector(_nrm, 3);
        if (!this.project(_a, _up.copy(_nrm), 8, _b, false)) _a.set(ax + dx * t, ay + dy * t, az + dz * t);
      } else if (m === n) _a.copy(_src);
      const i = S.append(this.li, _a.x, _a.y, _a.z, _b.x, _b.y, _b.z, false);
      if (i < 0) {
        this.newLineNext = true;
        break;
      }
      S.check(i);
    }
    this.spoolM[k] = Math.max(0, this.spoolM[k] - d);
    this.lx = _src.x;
    this.ly = _src.y;
    this.lz = _src.z;
  }

  /** A crater (not ours, not near a flame) cut the cord: samples over the hole go, unless the gap is < 3 m. */
  private gap(x: number, z: number, r: number): void {
    if (!(r >= 1.5) || this.store.live === 0) return;
    const b = this.burn;
    for (let f = 0; f < b.alive.length; f++) {
      if (!b.alive[f]) continue;
      if ((b.hx[f] - x) ** 2 + (b.hz[f] - z) ** 2 < (r + 25) ** 2) return;
    }
    const S = this.store;
    let n = 0;
    S.near(x, z, Math.min(8, r * 0.8), (j) => {
      if (n < _ends.length) _ends[n++] = j;
    });
    for (let m = 0; m < n; m++) S.free(_ends[m]);
  }

  // ───────────────────────────── IFuse ─────────────────────────────

  lay(on: boolean): void {
    this.latch = on;
    if (on) this.newLineNext = true;
  }

  knot(): boolean {
    const S = this.store;
    // tie it into the line being laid
    const L = this.li >= 0 ? S.lines[this.li] : null;
    if (this.laying && L && L.used && L.tail >= 0) {
      S.setKnot(L.tail);
      this.sound.clack();
      return true;
    }
    // else the nearest cord within 6 m of the source, else a lone charge here
    if (!this.source(_src, _nrm)) return false;
    let best = -1, bd = Infinity;
    S.near(_src.x, _src.z, 6, (j, d2) => {
      if (d2 < bd) {
        bd = d2;
        best = j;
      }
    });
    if (best >= 0) S.setKnot(best);
    else {
      const li = S.newLine(this.kind, true, this.ctx.engine.time);
      if (li < 0) return false;
      if (S.append(li, _src.x, _src.y, _src.z, _nrm.x, _nrm.y, _nrm.z, true) < 0) return false;
    }
    this.sound.clack();
    return true;
  }

  private nearestEnd(): number {
    const f = this.ctx.control?.active?.focus ?? this.ctx.engine.camera.position;
    let best = -1, bd = Infinity;
    this.store.forEachEnd((i) => {
      const S = this.store;
      const d = (S.x[i] - f.x) ** 2 + (S.y[i] - f.y) ** 2 + (S.z[i] - f.z) ** 2;
      if (d < bd) {
        bd = d;
        best = i;
      }
    });
    return best;
  }

  light(which: 'near' | 'both' | 'all' = 'near'): number {
    const S = this.store;
    if (S.live === 0) return 0;
    // what will burn (for the overhead shot)
    let n = 0;
    if (which === 'all') {
      S.forEachEnd((i) => {
        if (n >= _ends.length) return true;
        _ends[n++] = i;
      });
    } else {
      const e = this.nearestEnd();
      if (e < 0) return 0;
      _ends[n++] = e;
      this.lastLitLine = S.line[e];
      if (which === 'both') {
        const o = this.otherEnd(e);
        if (o >= 0) _ends[n++] = o;
      }
    }
    if (n === 0) return 0;
    const wait = this.cine(which === 'all' ? -1 : S.line[_ends[0]]);
    let fronts = 0;
    let len = 0;
    const kinds = new Set<number>();
    for (let m = 0; m < n; m++) {
      const i = _ends[m];
      if (!(S.flags[i] & F_LIVE)) continue;
      const L = S.lines[S.line[i]];
      if (L && !L.lit) len += L.len;
      kinds.add(S.kind[i]);
      fronts += this.burn.lightEnd(i, wait);
    }
    if (this.laying && this.li >= 0 && S.lines[this.li]?.lit) {
      this.latch = this.handLay = false;
      this.newLineNext = true;
    }
    this.sound.clack(true);
    for (const k of kinds) this.ctx.events.emit('fuse.lit', { kind: KIND_NAMES[k], length: Math.round(len) });
    return fronts;
  }

  /** ALT double-tap: the other end of the line just lit. */
  private lightOtherEnd(): number {
    const li = this.lastLitLine;
    if (li < 0) return this.light('near');
    const f = this.ctx.control?.active?.focus ?? this.ctx.engine.camera.position;
    let best = -1, bd = -1;
    const S = this.store;
    S.forEachEnd((i) => {
      if (S.line[i] !== li) return;
      const d = (S.x[i] - f.x) ** 2 + (S.z[i] - f.z) ** 2;
      if (d > bd) {
        bd = d;
        best = i;
      }
    });
    return best >= 0 ? this.burn.lightEnd(best, 0) : 0;
  }

  private otherEnd(e: number): number {
    const S = this.store;
    const li = S.line[e];
    let best = -1, bd = -1;
    S.forEachEnd((i) => {
      if (i === e || S.line[i] !== li) return;
      const d = (S.x[i] - S.x[e]) ** 2 + (S.z[i] - S.z[e]) ** 2;
      if (d > bd) {
        bd = d;
        best = i;
      }
    });
    return best;
  }

  /** Overhead cut for long lines / rings: the director films the drawing from above, the flame waits for it. */
  private cine(line: number): number {
    const ctx = this.ctx;
    if (!FUSE.cinematic) return 0;
    const S = this.store;
    let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity, y = 0, c = 0, len = 0;
    let ring = false;
    for (let i = 0; i < CAP; i++) {
      if (!(S.flags[i] & F_LIVE)) continue;
      if (line >= 0 && S.line[i] !== line) continue;
      const x = S.x[i], z = S.z[i];
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (z < minZ) minZ = z;
      if (z > maxZ) maxZ = z;
      y += S.y[i];
      c++;
      if (S.ring[i] >= 0) ring = true;
    }
    if (!c) return 0;
    for (const L of S.lines) if (L.used && (line < 0 || L === S.lines[line])) len += L.len;
    if (len < FUSE.cineMinLen && !ring) return 0;
    const dir = ctx.features.director;
    if (!dir?.cut) return 0;
    // phones / no post fx: a cheap cut, no waiting
    const cheap = !ctx.quality.current.postFx;
    const r = Math.max(30, 0.5 * Math.max(maxX - minX, maxZ - minZ));
    try {
      _a.set((minX + maxX) / 2, y / c, (minZ + maxZ) / 2);
      dir.cut(_a, { kind: 'top', radius: r, seconds: cheap ? 2 : FUSE.cineHoldS + 1.6 });
    } catch {
      return 0;
    }
    if (cheap) return 0;
    this.chaseT = FUSE.cineHoldS + 1.6;
    return FUSE.cineHoldS;
  }

  cut(): void {
    this.li = -1;
    this.newLineNext = true;
    this.lastOk = false;
  }

  /** Lay a polyline (LOCAL x / z pairs, ground-projected) as one written line; returns metres laid. */
  private layPolyline(pts: number[], kind: CordKind, spacing: number, knot: boolean): number {
    const S = this.store;
    const li = S.newLine(kind, false, this.ctx.engine.time);
    if (li < 0) return 0;
    let laid = 0;
    let first = -1, last = -1;
    for (let p = 0; p + 3 < pts.length; p += 2) {
      const x0 = pts[p], z0 = pts[p + 1], x1 = pts[p + 2], z1 = pts[p + 3];
      const d = Math.sqrt((x1 - x0) ** 2 + (z1 - z0) ** 2);
      const n = Math.max(1, Math.round(d / spacing));
      for (let m = p === 0 ? 0 : 1; m <= n; m++) {
        const t = m / n;
        const x = x0 + (x1 - x0) * t, z = z0 + (z1 - z0) * t;
        let g = 0;
        try {
          g = this.ctx.world.groundHeightAt(x, z);
        } catch {
          g = 0;
        }
        if (!Number.isFinite(g)) continue;
        const i = S.append(li, x, g + FUSE.lift, z, 0, 1, 0, knot && first < 0);
        if (i < 0) return laid;
        if (first < 0) first = i;
        last = i;
        S.check(i);
      }
      laid += d;
    }
    // a closed stroke (O, D, 0) is a ring charge
    if (first >= 0 && last >= 0 && first !== last && S.ring[first] < 0) {
      const ex = S.x[first] - S.x[last], ez = S.z[first] - S.z[last];
      if (ex * ex + ez * ez < FUSE.closeDist * FUSE.closeDist) {
        const r = S.makeRing(first, last);
        if (r >= 0 && S.join[first] < 0 && S.join[last] < 0) {
          S.join[first] = last;
          S.join[last] = first;
        }
      }
    }
    return laid;
  }

  write(text: string, at: THREE.Vector3, size: number, kind: CordKind = this.kind): number {
    const t = text.toUpperCase().slice(0, 24);
    const h = Math.max(10, Math.min(1200, size));
    // the spacing that fits the budget
    const room = Math.max(50, this.store.cap - this.store.live);
    const total = textLength(t) * h;
    const spacing = Math.max(FUSE.spacing, total / (room * 0.85));
    // facing the camera heading: glyph x → camera right, glyph y → away from the camera
    this.ctx.engine.camera.getWorldDirection(_fw);
    _fw.y = 0;
    if (_fw.lengthSq() < 1e-6) _fw.set(0, 0, -1);
    _fw.normalize();
    const rx = -_fw.z, rz = _fw.x;
    const W = t.length * ADVANCE - (ADVANCE - 0.6);
    let laid = 0;
    const pts: number[] = [];
    for (let c = 0; c < t.length; c++) {
      const ox = c * ADVANCE - W / 2;
      for (const s of glyph(t[c])) {
        pts.length = 0;
        for (let p = 0; p < s.pts.length; p += 2) {
          const u = (ox + s.pts[p]) * h, v = (s.pts[p + 1] - 0.5) * h;
          pts.push(at.x + rx * u + _fw.x * v, at.z + rz * u + _fw.z * v);
        }
        laid += this.layPolyline(pts, kind, spacing, s.knot);
      }
    }
    return laid;
  }

  ring(at: THREE.Vector3, radius: number, kind: CordKind = this.kind): number {
    const r = Math.max(8, Math.min(600, radius));
    const room = Math.max(40, this.store.cap - this.store.live);
    const circ = 2 * Math.PI * r;
    const spacing = Math.max(FUSE.spacing * 1.5, circ / (room * 0.85));
    const n = Math.max(24, Math.round(circ / spacing));
    const pts: number[] = [];
    for (let m = 0; m <= n; m++) {
      const a = (m / n) * Math.PI * 2;
      pts.push(at.x + Math.cos(a) * r, at.z + Math.sin(a) * r);
    }
    return this.layPolyline(pts, kind, spacing, false);
  }

  refill(): void {
    this.spoolM.fill(FUSE.spool);
  }

  clear(): void {
    this.burn.clear();
    this.store.clear();
    this.render.clearChar();
    this.li = -1;
    this.newLineNext = true;
    this.latch = this.handLay = false;
    this.laying = false;
  }

  get stats(): FuseStats {
    const S = this.store;
    let lines = 0, rings = 0;
    for (const L of S.lines) if (L.used) lines++;
    for (const R of S.rings) if (R.used && !R.fired) rings++;
    return {
      kind: KIND_NAMES[this.kind], laying: this.laying, spoolM: Math.round(this.spoolM[this.kind]), lines, samples: S.live,
      fronts: this.burn.fronts, rings, knots: S.knots, burntM: Math.round(this.burn.burntM), ringsFired: this.burn.ringsFired,
      knotsFired: this.burn.knotsFired,
    };
  }

  command(args: string[]): string {
    return fuseCommand(this, this.ctx, args);
  }

  dispose(): void {
    for (const o of this.offs) o();
    this.offs.length = 0;
    this.sound.stopAll();
    this.burn.clear();
    this.store.clear();
    this.render.dispose();
    this.sparkProxy?.removeFromParent();
    this.sparkProxy = null;
  }
}

// ───────────────────────────── the video-maker verb ─────────────────────────────

function kindOf(w: string | undefined): CordKind | null {
  const s = (w ?? '').toLowerCase();
  if (s === 'det' || s === 'detcord' || s === 'd') return 0;
  if (s === 'slow' || s === 'fuse' || s === 's') return 1;
  if (s === 'thermite' || s === 'therm' || s === 't') return 2;
  return null;
}

function num(args: string[], key: string): number | null {
  const i = args.indexOf(key);
  if (i < 0) return null;
  const v = Number(args[i + 1]);
  return Number.isFinite(v) ? v : null;
}

/** here / a place phrase → LOCAL point (y = ground). */
function where(ctx: GameContext, words: string[], out: THREE.Vector3): THREE.Vector3 | null {
  const f = ctx.control?.active?.focus ?? ctx.engine.camera.position;
  if (!words.length || words[0] === 'here') out.copy(f);
  else if (words[0] === 'ahead') {
    ctx.engine.camera.getWorldDirection(_fw);
    _fw.y = 0;
    _fw.normalize();
    out.copy(f).addScaledVector(_fw, Number(words[1]) || 150);
  } else {
    const t = ctx.commands.findTarget(words);
    if (!t) return null;
    out.set(t.x - ctx.origin.offset.x, f.y, t.z - ctx.origin.offset.z);
  }
  try {
    const g = ctx.world.groundHeightAt(out.x, out.z);
    if (Number.isFinite(g)) out.y = g;
  } catch {
    /* world */
  }
  return out;
}

const KEYS = ['size', 'kind', 'radius'];
const _at = new THREE.Vector3();

export function fuseCommand(s: FuseSystem, ctx: GameContext, args: string[]): string {
  const a = (args[0] ?? 'status').toLowerCase();
  const k0 = kindOf(a);
  if (k0 !== null) {
    return s.selectKind(k0) ? `${KIND_LABELS[k0]} selected: hold FIRE to lay, tap FIRE to knot, ALT to light` : `${KIND_LABELS[k0]} set (no weapon host here: become car / foot / a plane to lay by hand)`;
  }
  switch (a) {
    case 'status':
      return JSON.stringify(s.stats);
    case 'lay': {
      const on = (args[1] ?? 'on').toLowerCase() !== 'off';
      const k = kindOf(args[2]);
      if (k !== null) s.kind = k;
      s.lay(on);
      return on ? `laying ${KIND_LABELS[s.kind]} behind you (fuse lay off to stop)` : `stopped laying (${s.stats.samples} samples on the ground)`;
    }
    case 'knot':
      return s.knot() ? 'knot charge tied' : 'error: nothing to tie a knot on here';
    case 'light': {
      const w = (args[1] ?? 'near').toLowerCase();
      const which = w === 'all' ? 'all' : w === 'both' ? 'both' : 'near';
      const n = s.light(which);
      return n > 0 ? `lit (${which}): ${n} flame front(s) running` : 'error: no cord to light (lay some first: fuse lay on)';
    }
    case 'cut':
      s.cut();
      return 'cord cut: the next stretch starts a new line';
    case 'refill':
      s.refill();
      return 'spools full (3 km each)';
    case 'clear':
      s.clear();
      return 'every cord and burn mark cleared';
    case 'write': {
      // the text: a quoted phrase or the next word
      const joined = args.slice(1).join(' ').trim();
      const mq = /^["'“](.*?)["'”]\s*(.*)$/.exec(joined);
      const text = mq ? mq[1] : (args[1] ?? '');
      const restStr = mq ? mq[2] : args.slice(2).join(' ');
      if (!text.trim()) return 'error: fuse write "<text>" [here|<place>] [size m] [kind k]';
      const tail = restStr.split(/\s+/).filter(Boolean);
      const words = tail.filter((w, j) => !KEYS.includes(w) && !KEYS.includes(tail[j - 1] ?? ''));
      const at = where(ctx, words, _at);
      if (!at) return `error: unknown place "${words.join(' ')}"`;
      const size = num(tail, 'size') ?? 120;
      const k = kindOf(tail[tail.indexOf('kind') + 1]);
      const m = s.write(text, at, size, k ?? s.kind);
      return m > 0 ? `wrote "${text.toUpperCase()}" in ${Math.round(size)} m letters (${Math.round(m)} m of ${KIND_LABELS[k ?? s.kind]}): fuse light all` : 'error: nothing laid (sample budget full? fuse clear)';
    }
    case 'ring': {
      const tail = args.slice(1);
      const words = tail.filter((w, j) => !KEYS.includes(w) && !KEYS.includes(tail[j - 1] ?? ''));
      const at = where(ctx, words, _at);
      if (!at) return `error: unknown place "${words.join(' ')}"`;
      const r = num(tail, 'radius') ?? 120;
      const k = kindOf(tail[tail.indexOf('kind') + 1]);
      const m = s.ring(at, r, k ?? s.kind);
      return m > 0 ? `ring charge laid: ${Math.round(r)} m radius (${Math.round(m)} m of cord). fuse light all = everything inside jumps` : 'error: nothing laid';
    }
    default:
      return `error: unknown fuse command "${a}" · ${FUSE_DOC}`;
  }
}
