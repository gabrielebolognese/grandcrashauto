import * as THREE from 'three';
import { CONFIG } from '../../config';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { reportError } from '../../core/debugOverlay';
import { Rng } from '../../core/rng';
import { Birds, type Flock } from './Birds';
import { ANIMALS } from './config';
import { Herds } from './Herds';
import { AnimalVoices } from './voices';
import type { AnimalsApi, FlockInfo, FlockSpawn, HerdInfo, HerdSpawn, HerdSpecies } from './types';
import { len2 } from '../../core/math';
import { earthHidden } from '../../world/flat';

/**
 * C05 · Animals (feature `animals`, slot postVehicle, `ctx.features.animals`). Birds slice: flocks (Birds.ts) + the
 * AMBIENT bird life around the player: pigeons pecking on city plazas and parks (drive through them!), gulls sitting
 * on beaches and circling over the coast, a starling murmuration at dusk placed between you and the low sun, and
 * V's of geese crossing the sky by day. Explosions knock birds out of the sky and startle flocks far around, horns
 * flush ground flocks, F02 shockwave fronts call knockFlocks every fixed step (T5 hook in ShockwaveSystem).
 */

const _p = new THREE.Vector3();
const _dir = new THREE.Vector3();
const _hand = { position: new THREE.Vector3(), velocity: new THREE.Vector3(), yaw: 0, pitch: 0, agl: 0, grounded: true };

export class AnimalsSystem implements FeatureSystem, AnimalsApi {
  readonly name = 'animals';
  birdsSys: Birds | null = null;
  herdsSys: Herds | null = null;
  private voices: AnimalVoices | null = null;
  private offs: (() => void)[] = [];
  private ambT = 1.5;
  /** G07 flat worlds: Earth's bird life stays on Earth */
  private flat = false;
  private coastT = 0;
  private geeseT = 60;
  /** Ambient keys recently removed / emptied: no respawn before this bird time. */
  private readonly cool = new Map<string, number>();

  constructor(private ctx: GameContext) {}

  init(): void {
    const b = new Birds(this.ctx);
    b.init();
    this.birdsSys = b;
    const H = new Herds(this.ctx);
    try {
      H.init();
      this.herdsSys = H;
      this.voices = new AnimalVoices(this.ctx);
      H.voices = this.voices;
    } catch (err) {
      reportError('[animals] herds init failed', err);
      this.herdsSys = null;
    }
    const ev = this.ctx.events;
    this.offs.push(
      ev.on('originShift', ({ delta }) => {
        b.shift(delta.x, delta.z);
        this.herdsSys?.shift(delta.x, delta.z);
      }),
      ev.on('explosion', (e) => {
        const r = Math.max(1, e.radius);
        b.knock(e.position, r * ANIMALS.knockK + 5, Math.min(1, Math.max(0.3, r / 20)), 'blast');
        b.scatterNear(e.position, r * ANIMALS.startleK + 150, 1);
        this.herdBlast(e.position, r);
      }),
      ev.on('damage.hit', (e) => {
        const H2 = this.herdsSys;
        if (!H2 || !H2.total) return;
        const I = e.input;
        const k = I.kind;
        const p = I.position;
        const src = I.source ?? '';
        if (k === 'explosion') this.herdBlast(p, Math.max(1, I.radius));
        else if (src !== 'animals' && src !== 'hero.land') {
          // direct hits: punches, ki blasts, smashes, weapon impacts, beams, bullets
          if (k === 'impact' || k === 'beam' || k === 'bullet') {
            const dir = I.dir ?? (I.velocity && I.velocity.lengthSq() > 0.01 ? _dir.copy(I.velocity).normalize() : null);
            const speed = k === 'bullet' ? 4 : Math.min(36, 8 + Math.min(60, I.impulse) * 0.9);
            H2.hitAt(p, k === 'bullet' ? 0.6 : Math.max(0.8, Math.min(12, I.radius)), speed, dir, k === 'beam' ? Math.min(400, I.length ?? 0) : 0);
          }
          if (k !== 'impact' || I.radius > 2) H2.scareAt(p.x, p.z, 40 + I.radius * 2, 1);
        }
        this.coopHit(p, I.radius);
      }),
      ev.on('horn', (e) => {
        if (!e.on) return;
        b.scatterNear(e.position, 45, 0.6);
        this.herdsSys?.alertAt(e.position.x, e.position.z, ANIMALS.hornReach * 2.5);
        this.herdsSys?.scareAt(e.position.x, e.position.z, ANIMALS.hornReach, 1);
      }),
      ev.on('heroLand', (e) => {
        // ground pound: a ring of airborne animals
        const H2 = this.herdsSys;
        if (!H2 || e.speed < 12) return;
        const r = Math.min(42, 5 + e.speed * 0.11);
        H2.blast(e.position, r, Math.min(26, 7 + e.speed * 0.07), r * 4, 0.78, 'hero');
      }),
      ev.on('carReset', (e) => void (e.keepScene || this.herdsSys?.standAll())),
      ev.on('qualityChanged', () => this.fitBudget()),
    );
  }

  dispose(): void {
    for (const off of this.offs) off();
    this.offs = [];
    this.birdsSys?.dispose();
    this.birdsSys = null;
    this.herdsSys?.dispose();
    this.herdsSys = null;
    this.voices?.dispose();
    this.voices = null;
  }

  fixedUpdate(): void {
    try {
      this.herdsSys?.fixedUpdate();
    } catch (err) {
      reportError('[animals] herds fixed step failed', err);
    }
  }

  /** Blasts: animals near fly, herds far around stampede. */
  private herdBlast(p: THREE.Vector3, r: number): void {
    const H = this.herdsSys;
    if (!H || !H.total) return;
    const speed = Math.min(44, 10 + r * 1.3);
    H.blast(p, r * ANIMALS.launchK + 4, speed, r * ANIMALS.stampedeK + 60, 0.55, 'blast');
  }

  /** A hit on a chicken coop (S03 prop) lets the chickens out. */
  private coopHit(p: THREE.Vector3, r: number): void {
    const H = this.herdsSys;
    if (!H) return;
    for (const h of H.herds) {
      if (!h.coop || h.coopBurst) continue;
      const d2 = (h.coop.x - p.x) ** 2 + (h.coop.z - p.z) ** 2;
      if (d2 < (r + 3) ** 2) H.coopBurst(h);
    }
  }

  update(dt: number): void {
    const b = this.birdsSys;
    if (!b) return;
    b.update(dt);
    const H = this.herdsSys;
    if (H) {
      try {
        H.update(dt);
        if (H.wildDue(dt)) {
          const me = this.me();
          H.updateWild(me.x, me.z, !earthHidden(this.ctx) && (this.ctx.game.state === 'driving' || this.ctx.game.state === 'title' || this.ctx.game.state === 'menu'));
        }
      } catch (err) {
        reportError('[animals] herds update failed', err);
      }
    }
    // G07 flat worlds (T2's suspend protocol): the ambient flocks (plazas, beaches, coasts, dusk, geese) belong to the
    // hidden Earth → gone at once, none spawn in the void (the query override even says "coast" everywhere); flocks
    // you spawn yourself still fly there. Earth back → ambient life resumes on the next pass.
    const flat = earthHidden(this.ctx);
    if (flat !== this.flat) {
      this.flat = flat;
      if (flat) for (let i = b.flocks.length - 1; i >= 0; i--) if (b.flocks[i].ambient) b.remove(b.flocks[i]);
      this.ambT = flat ? 0 : 1;
    }
    if (flat) return;
    this.ambT -= dt;
    if (this.ambT <= 0) {
      this.ambT = 2;
      try {
        this.ambient();
      } catch (err) {
        reportError('[animals] ambient birds failed', err);
      }
    }
  }

  // ───────────────────────────── API ─────────────────────────────
  knockFlocks(center: THREE.Vector3, radius: number, strength: number): number {
    return this.birdsSys?.knock(center, radius, strength, 'shockwave') ?? 0;
  }

  scatterFlocks(center: THREE.Vector3, radius: number, strength = 1): number {
    return this.birdsSys?.scatterNear(center, radius, strength) ?? 0;
  }

  addFlock(o: FlockSpawn): number {
    return this.birdsSys?.add(o)?.id ?? 0;
  }

  removeFlock(id: number): boolean {
    const b = this.birdsSys;
    const f = b?.byId(id);
    if (!b || !f) return false;
    b.remove(f);
    return true;
  }

  flocks(): FlockInfo[] {
    const b = this.birdsSys;
    return b ? b.flocks.map((f) => b.info(f)) : [];
  }

  get birds(): number {
    return this.birdsSys?.alive ?? 0;
  }

  // T2 hook (T2-N13-b): petrify (herd animals within r of a LOCAL point turn to stone in the colour hex / back).
  petrify(center: THREE.Vector3, radius: number, hex: number): number {
    // T5 (ASK-T2): birds in the radius turn to stone too and drop out of the sky (they shatter where they land)
    return (this.herdsSys?.petrify(center, radius, hex) ?? 0) + (this.birdsSys?.petrify(center, radius, hex) ?? 0);
  }

  unpetrify(center: THREE.Vector3, radius: number, shatter = 0): number {
    return this.herdsSys?.unpetrify(center, radius, shatter) ?? 0;
  }

  // ── herds ──
  addHerd(o: HerdSpawn): number {
    return this.herdsSys?.add(o)?.id ?? 0;
  }

  spawnLoose(kind: HerdSpecies, pos: THREE.Vector3, vel: THREE.Vector3, o?: { owner?: string; seed?: number }): number {
    return this.herdsSys?.spawnLoose(kind, pos.x, pos.y, pos.z, vel.x, vel.y, vel.z, o?.owner ?? 'loose', o?.seed)?.id ?? 0;
  }

  herdPos(id: number, out: THREE.Vector3): THREE.Vector3 | null {
    const H = this.herdsSys;
    const i = H?.byId(id)?.members[0];
    return H && i !== undefined ? out.set(H.x[i], H.y[i], H.z[i]) : null;
  }

  removeHerd(id: number): void {
    const H = this.herdsSys;
    const h = H?.byId(id);
    if (H && h) H.remove(h);
  }

  herdCount(id: number): number {
    return this.herdsSys?.byId(id)?.members.length ?? 0;
  }

  herds(): HerdInfo[] {
    const H = this.herdsSys;
    return H ? H.herds.map((h) => H.info(h)) : [];
  }

  stampedeAt(center: THREE.Vector3, radius: number): number {
    return this.herdsSys?.scareAt(center.x, center.z, radius, 1) ?? 0;
  }

  // T2 hook (T2-N07-b): wormhole gates carry animals (AnimalsApi.portalPass)
  portalPass(visit: (x0: number, y0: number, z0: number, x1: number, y1: number, z1: number, out: { m: THREE.Matrix4; dv: THREE.Vector3 }) => boolean, out: { m: THREE.Matrix4; dv: THREE.Vector3 }): number {
    const H = this.herdsSys;
    return H && H.total ? H.portalPass(visit, out) : 0;
  }

  // T4 hook (F07): tornado vortex (AnimalsApi.vortex)
  vortex(cx: number, cz: number, radius: number, field: (x: number, y: number, z: number, vx: number, vy: number, vz: number, out: THREE.Vector3) => boolean): number {
    return this.herdsSys?.vortex(cx, cz, radius, field) ?? 0;
  }

  launchAt(center: THREE.Vector3, radius: number, speed: number): number {
    return this.herdsSys?.launchAt(center, radius, speed) ?? 0;
  }

  ringLaunch(center: THREE.Vector3, inner: number, outer: number, dv: number): number {
    const H = this.herdsSys;
    if (!H || !H.total) return 0;
    return H.ringLaunch(center, inner, outer, dv);
  }

  get animals(): number {
    return this.herdsSys?.total ?? 0;
  }

  private fitBudget(): void {
    this.herdsSys?.fitBudget();
    const b = this.birdsSys;
    if (!b) return;
    const cap = b.budget();
    for (let i = b.flocks.length - 1; i >= 0 && b.used > cap; i--) if (b.flocks[i].ambient) b.remove(b.flocks[i]);
  }

  // ───────────────────────────── ambient bird life ─────────────────────────────
  /** Where the player is (LOCAL) + forward; the camera in menus. */
  private me(): { x: number; y: number; z: number; fx: number; fz: number } {
    const ctx = this.ctx;
    if (ctx.game.state === 'driving' || ctx.game.state === 'paused') {
      const h = ctx.control.handoff(_hand);
      return { x: h.position.x, y: h.position.y, z: h.position.z, fx: Math.sin(h.yaw), fz: Math.cos(h.yaw) };
    }
    const c = ctx.engine.camera;
    c.getWorldDirection(_p);
    const l = len2(_p.x, _p.z) || 1;
    return { x: c.position.x, y: c.position.y, z: c.position.z, fx: _p.x / l, fz: _p.z / l };
  }

  private ambient(): void {
    const b = this.birdsSys!;
    const ctx = this.ctx;
    const st = ctx.game.state;
    if (st !== 'driving' && st !== 'title' && st !== 'menu') return;
    const me = this.me();
    const night = (ctx.env.nightFactor ?? 0) > 0.55;
    const hours = ctx.env.clockHours ?? 12;
    const o = ctx.origin.offset;
    // retire ambient flocks out of range / out of their hours
    for (let i = b.flocks.length - 1; i >= 0; i--) {
      const f = b.flocks[i];
      if (!f.ambient) continue;
      const d = len2(f.p.cx - me.x, f.p.cz - me.z);
      const keep = f.kind === 'pigeon' ? 650 : f.kind === 'starling' ? 2600 : 2200;
      if (d > keep || (f.leaving && d > 1400) || f.age > (f.kind === 'goose' ? 240 : 1e9)) {
        this.cool.set(f.ambient, b.t + (f.alive < f.count * 0.5 ? 240 : 60));
        b.remove(f);
        continue;
      }
      if (f.alive < f.count * 0.25 && f.alive > 0 && !f.leaving) this.leave(f, me);
      if (f.kind === 'starling' && !f.leaving && !this.dusk(hours)) this.leave(f, me);
    }
    if (!ANIMALS.ambient || !ANIMALS.birds) return;
    const budget = b.budget();
    const room = () => budget * 0.85 - b.used;
    const ready = (key: string) => (this.cool.get(key) ?? -1) < b.t && !b.flocks.some((f) => f.ambient === key);
    // 1 · pigeons on city plazas / parks, gulls on the beaches (ground flocks), by day
    const data = ctx.world.data;
    const cb = CONFIG.world.cityBounds;
    const ax = me.x + o.x, az = me.z + o.z;
    const inCity = ax > cb.minX - 300 && ax < cb.maxX + 300 && az > cb.minZ - 300 && az < cb.maxZ + 300;
    if (!night && inCity && data?.wanderAreas?.length) {
      let pigeons = 0, beach = 0;
      for (const f of b.flocks) if (f.ambient?.startsWith('pig:')) pigeons++;
      else if (f.ambient?.startsWith('beach:')) beach++;
      const near = data.wanderAreas
        .map((w) => ({ w, d: len2((w.minX + w.maxX) / 2 - me.x, (w.minZ + w.maxZ) / 2 - me.z) }))
        .filter((e) => e.d < 380)
        .sort((a, c) => a.d - c.d);
      for (const { w } of near) {
        const isBeach = w.kind === 'beach';
        if (isBeach ? beach >= 1 : pigeons >= 2) continue;
        const key = `${isBeach ? 'beach' : 'pig'}:${w.id}`;
        if (!ready(key) || room() < 40) continue;
        const r = Rng.from(CONFIG.game.seed, w.id, 5051);
        const hw = (w.maxX - w.minX) / 2, hd = (w.maxZ - w.minZ) / 2;
        _p.set((w.minX + w.maxX) / 2 + r.range(-0.4, 0.4) * hw, w.y, (w.minZ + w.maxZ) / 2 + r.range(-0.4, 0.4) * hd);
        const f = b.add({
          kind: isBeach ? 'gull' : 'pigeon', position: _p, count: isBeach ? r.int(12, 22) : r.int(16, 34),
          radius: Math.max(3, Math.min(isBeach ? 14 : 7, hw * 0.6, hd * 0.6)), ground: true, ambient: key,
        });
        if (f) {
          if (isBeach) beach++;
          else pigeons++;
        }
      }
    }
    // 2 · gulls circling over the nearest stretch of sea (probe the coast every 6 s when none is around)
    this.coastT -= 2;
    if (!night && this.coastT <= 0 && !b.flocks.some((f) => f.ambient?.startsWith('coast:'))) {
      this.coastT = 6;
      const hit = this.findSea(me.x, me.z);
      if (hit) {
        const key = `coast:${Math.round((hit.x + o.x) / 800)}:${Math.round((hit.z + o.z) / 800)}`;
        if (ready(key) && room() > 40) {
          const r = Rng.from(CONFIG.game.seed, Math.round((hit.x + o.x) / 800), Math.round((hit.z + o.z) / 800), 5052);
          _p.set(hit.x, b.groundAt(hit.x, hit.z) + r.range(28, 55), hit.z);
          b.add({ kind: 'gull', position: _p, count: r.int(14, 28), radius: r.range(30, 55), ambient: key });
        }
      }
    }
    // 3 · the dusk murmuration, between you and the low sun
    if (this.dusk(hours) && !b.flocks.some((f) => f.ambient?.startsWith('murm:'))) {
      const day = Math.floor((ctx.env.clockHours ?? 0) >= 0 ? b.t / 600 : 0);
      const key = `murm:${day}`;
      const n = Math.min(1500, Math.floor(room()));
      if (ready(key) && n >= 200) {
        const sd = GLOBAL_UNIFORMS.uSunDir.value;
        let sx = sd.x, sz = sd.z;
        const sl = len2(sx, sz);
        if (sl < 0.05) {
          sx = me.fx;
          sz = me.fz;
        } else {
          sx /= sl;
          sz /= sl;
        }
        const dist = 520 + Math.random() * 280;
        const side = (Math.random() - 0.5) * 260;
        const x = me.x + sx * dist - sz * side, z = me.z + sz * dist + sx * side;
        _p.set(x, b.groundAt(x, z) + 85 + Math.random() * 40, z);
        b.add({ kind: 'starling', position: _p, count: n, ambient: key });
      }
    }
    // 4 · geese crossing the view by day
    if (!night && hours > 6.5 && hours < 19.5) {
      this.geeseT -= 2;
      if (this.geeseT <= 0) {
        this.geeseT = ANIMALS.geeseEvery * (0.7 + Math.random() * 0.6);
        if (room() > 30) {
          const rx = -me.fz, rz = me.fx;
          const sgn = Math.random() < 0.5 ? 1 : -1;
          const ahead = 350 + Math.random() * 250;
          const x = me.x + me.fx * ahead + rx * 1000 * sgn, z = me.z + me.fz * ahead + rz * 1000 * sgn;
          const heading = Math.atan2(-rx * sgn, -rz * sgn) + (Math.random() - 0.5) * 0.4;
          _p.set(x, Math.max(b.groundAt(x, z), me.y) + 110 + Math.random() * 60, z);
          b.add({ kind: 'goose', position: _p, count: 12 + Math.floor(Math.random() * 17), heading, ambient: `geese:${Math.floor(b.t)}` });
        }
      }
    }
  }

  private dusk(h: number): boolean {
    return h >= ANIMALS.duskFrom && h <= ANIMALS.duskTo;
  }

  /** The flock gives up: flies off away from the player (removed once far). */
  private leave(f: Flock, me: { x: number; z: number }): void {
    if (f.canLand) return;
    const dx = f.p.cx - me.x, dz = f.p.cz - me.z;
    const l = len2(dx, dz) || 1;
    f.leaving = true;
    f.leaveX = dx / l;
    f.leaveZ = dz / l;
  }

  /** A point over the open sea within ~1.1 km (8 directions × 3 rings), nearest first; null inland. */
  private findSea(x: number, z: number): { x: number; z: number } | null {
    const od = this.ctx.world.oceanDistance;
    if (!od) return null;
    for (const r of [250, 600, 1050]) {
      for (let k = 0; k < 8; k++) {
        const a = (k / 8) * Math.PI * 2;
        const px = x + Math.cos(a) * r, pz = z + Math.sin(a) * r;
        let d = 0;
        try {
          d = od.call(this.ctx.world, px, pz);
        } catch {
          d = 0;
        }
        if (d > 20 && d < 900) return { x: px, z: pz };
      }
    }
    return null;
  }
}
