import * as THREE from 'three';
import { G } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import { WRATH } from './config';
import type { PowerId, Stroke } from './Stroke';

/**
 * T2-N01 · The eight powers. Each runs along a stroke through its Runner: `at()` is called every `spacing()` metres as
 * the front passes (LOCAL point on the ground + unit tangent), `head()` every frame at the front itself, `start()` /
 * `end()` once. Owner APIs are duck-typed (they are other lanes' optional features) with fallbacks: D01 blasts + fx.
 * No allocation per call (module temps); the owners' own costs are capped in config (mods, meteors, tornadoes).
 */

export interface Batch {
  id: number;
  /** Game seconds since the unleash. */
  t: number;
  runners: Runner[];
  /** Rift trench segment (m) for this unleash (longer when the rifts are long: ≤ maxMods modifiers). */
  riftSeg: number;
  /** Terrain modifiers used. */
  mods: number;
  /** A fire stroke is part of it (tornadoes come out burning). */
  fire: boolean;
  /** The first-contact slow-mo already happened. */
  slow: boolean;
  /** ABSOLUTE bounds of every stroke (the Signature frames them). */
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
  /** Preview clock (s) at the unleash: the ribbon's scar times are relative to it. */
  clock0: number;
  /** Clock when every runner finished (-1 = still running). */
  doneAt: number;
  /** Has a rift (its magma scar glows 4 × longer). */
  rift: boolean;
}

export interface Runner {
  st: Stroke;
  batch: Batch;
  /** 0 waiting for its delay · 1 running · 2 ending (waits for the owner) · 3 done. */
  state: number;
  /** Head arc length (m). */
  s: number;
  /** Next event arc length (Infinity = no more events). */
  next: number;
  /** Events fired. */
  k: number;
  hint: number;
  evHint: number;
  /** Power the runner actually uses (a fallback may swap it: tornado → force). */
  power: PowerId;
  /** Owner object id (tornado id). */
  id: number;
  /** Game time of the last bolt / head effect. */
  lastBolt: number;
  headT: number;
  /** Previous event point, ABSOLUTE (NaN = none). */
  px: number;
  pz: number;
  /** Ending timer (s). */
  endT: number;
}

export interface PowerHost {
  readonly ctx: GameContext;
  readonly phone: boolean;
  /** Game clock (s). */
  readonly clock: number;
  /** LOCAL ground height. */
  ground(x: number, z: number): number;
  /** ABSOLUTE point inside a flat zone (city / airport): no terrain cuts there. */
  flat(ax: number, az: number): boolean;
  /** Something big passed near the player: slow-mo once per unleash (rift / force). */
  contact(r: Runner, p: THREE.Vector3): void;
  /** Camera quake scaled by the distance to the camera. */
  quake(p: THREE.Vector3, k: number): void;
  sound(kind: 'rumble' | 'whoosh' | 'crackle' | 'thud', p: THREE.Vector3, k: number): void;
}

export interface PowerImpl {
  spacing(r: Runner, h: PowerHost): number;
  /** Metres ahead of the head the events fire (meteors land as the front passes). */
  lead?(r: Runner, h: PowerHost): number;
  start?(r: Runner, h: PowerHost, p: THREE.Vector3, tan: THREE.Vector3): void;
  at(r: Runner, h: PowerHost, p: THREE.Vector3, tan: THREE.Vector3, last: boolean, eta: number): void;
  head?(r: Runner, h: PowerHost, p: THREE.Vector3, tan: THREE.Vector3, dt: number): void;
  /** true = the head waits (a tornado lagging behind) / the runner is not finished yet once at the end. */
  wait?(r: Runner, h: PowerHost): boolean;
  end?(r: Runner, h: PowerHost): void;
}

// ── temps ──
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _c = new THREE.Vector3();
const _up = new THREE.Vector3(0, 1, 0);

type FxBlast = (o: { position: THREE.Vector3; velocity?: THREE.Vector3; radius?: number; damage?: boolean; source?: string }) => unknown;
interface NpcBlast {
  ragdollBlast?(center: THREE.Vector3, radius: number, speed: number): number;
}

const SRC = 'wrath';
const lerp = (a: number, b: number, t: number) => a + (b - a) * Math.max(0, Math.min(1, t));
/** Cheap deterministic 0..1 from two ints. */
const hash01 = (a: number, b: number) => {
  let x = (a * 374761393 + b * 668265263) | 0;
  x = Math.imul(x ^ (x >>> 13), 1274126177);
  return ((x ^ (x >>> 16)) >>> 0) / 4294967296;
};

function blast(h: PowerHost, p: THREE.Vector3, radius: number, source: string): void {
  const fx = h.ctx.fx as unknown as { blast?: FxBlast };
  if (typeof fx.blast === 'function') {
    fx.blast({ position: p, radius, damage: true, source });
    return;
  }
  if (h.ctx.fx.explosionEx) h.ctx.fx.explosionEx({ position: p, radius, kind: 'impact', nearSurface: 'ground', light: false });
  else h.ctx.fx.explosion(p, radius / 6);
  h.ctx.damage?.apply({ position: p, radius, impulse: 14, kind: 'explosion', source, legacyEvent: true });
}

// ─────────────────────────────── 1 · Rift ───────────────────────────────
const RIFT: PowerImpl = {
  spacing: (r) => r.batch.riftSeg,
  start(r, h, p) {
    h.sound('rumble', p, 1);
    h.ctx.fx.dust(p, 2.5, 0xb59a78);
  },
  at(r, h, p, tan, last) {
    const ctx = h.ctx;
    const w = r.st.width;
    const off = ctx.origin.offset;
    const ax = p.x + off.x;
    const az = p.z + off.z;
    const depth = lerp(WRATH.riftDepthMin, WRATH.riftDepthMax, (w - 6) / 54);
    if (Number.isFinite(r.px)) {
      const dx = ax - r.px;
      const dz = az - r.pz;
      const d = Math.sqrt(dx * dx + dz * dz);
      // mid point (LOCAL) of the new segment
      _a.set((ax + r.px) / 2 - off.x, 0, (az + r.pz) / 2 - off.z);
      _a.y = h.ground(_a.x, _a.z);
      const terrain = ctx.terrain as { addModifier?(m: object): number } | undefined;
      const cut = !!terrain?.addModifier && r.batch.mods < WRATH.maxMods && !h.flat(r.px, r.pz) && !h.flat(ax, az);
      if (cut) {
        r.batch.mods++;
        const jag = (hash01(r.st.id, r.k) - 0.5) * w * 0.25; // a jagged fault: segments wander a little
        terrain!.addModifier!({
          kind: 'trench', ax: r.px, az: r.pz, dirX: dx + -tan.z * jag * 0.02, dirZ: dz + tan.x * jag * 0.02, len: d + w * 0.25,
          r: w * 0.5, depth, rim: WRATH.riftRim, source: 'wrath rift',
        });
      } else {
        // flat zones (the city, the airport) or no W06: a chain of D04 bowls
        ctx.craters?.add({ position: _a, radius: Math.max(3, w * 0.5), depth: depth * 0.5, rim: Math.min(4, w * 0.08), cut: false, source: 'wrath.rift' });
      }
      // slabs: everything near pops up (and falls into the cut), buildings across it come down
      ctx.damage?.apply({ position: _a, radius: w * 0.8, impulse: 8 + w * 0.12, kind: 'shake', damage: 2200 + w * 60, source: 'wrath.rift', falloff: 'smooth' });
      ctx.physics.applyRadialImpulse(_a, w * 0.7, 5, G.PLAYER | G.PARKED | G.DEBRIS | G.PROP, 1.2);
      ctx.fx.dust(_a, 2 + w * 0.05, 0xa88f70);
      ctx.damage?.debris.burst(_a, { count: Math.min(4, 1 + Math.round(w / 20)), size: Math.min(3, 0.8 + w * 0.04), look: 'dirt', speed: 9 });
      h.contact(r, _a);
      h.quake(_a, 0.55);
    }
    r.px = ax;
    r.pz = az;
    if (last) h.sound('thud', p, 1);
  },
  head(r, h, p, tan) {
    if (h.clock - r.headT < 0.11) return;
    r.headT = h.clock;
    // the dust curtain + sparks run ahead of the crack
    const w = r.st.width;
    _b.copy(p).addScaledVector(tan, w * 0.6);
    _b.y = h.ground(_b.x, _b.z) + 1;
    h.ctx.fx.dust(_b, 1.2 + w * 0.03, 0xc8b394);
    h.sound('rumble', p, 0.5);
  },
};

// ─────────────────────────────── 2 · Firewall ───────────────────────────────
const FIRE: PowerImpl = {
  spacing: () => WRATH.fireStep,
  start(r, h, p) {
    h.sound('whoosh', p, 1);
  },
  at(r, h, p, _tan, last) {
    const ctx = h.ctx;
    const w = r.st.width;
    ctx.fire?.ignite(p, w * 0.5, 1);
    const every = Math.max(1, Math.round(WRATH.firePatchStep / Math.max(1, WRATH.fireStep)));
    if (r.k % every === 0 || last) ctx.fx.fuelFire?.({ position: p, size: Math.max(3, w * 0.45), duration: WRATH.fireBurnS, onWater: ctx.world.isDeepWater(p.x, p.z) });
    ctx.damage?.apply({ position: p, radius: w * 0.6, impulse: 0, kind: 'fire', damage: 160, source: 'wrath.fire', push: false });
    if (last) ctx.craters?.mark(p, Math.max(4, w * 0.5), 'scorch');
  },
  head(r, h, p, tan) {
    if (h.clock - r.headT < 0.16) return;
    r.headT = h.clock;
    // the flame curtain riding the front: fire puffs racing along
    const w = r.st.width;
    _b.copy(p).addScaledVector(tan, 2);
    _b.y = h.ground(_b.x, _b.z) + w * 0.2;
    h.ctx.fx.explosionEx?.({ position: _b, radius: Math.max(3, w * 0.3), kind: 'secondary', nearSurface: null, light: false });
    h.sound('crackle', p, 0.6);
  },
};

// ─────────────────────────────── 3 · Lightning fence ───────────────────────────────
interface StrikeApi {
  strike(o: { to: THREE.Vector3; superbolt?: boolean; source?: string }): boolean;
  arc(from: THREE.Vector3, to: THREE.Vector3, width?: number, life?: number): boolean;
}
const LIGHTNING: PowerImpl = {
  spacing: (r) => lerp(WRATH.boltMin, WRATH.boltMax, hash01(r.st.id, r.k)),
  at(r, h, p, _tan, last) {
    const ctx = h.ctx;
    const S = (ctx.features as { stormstrike?: StrikeApi }).stormstrike;
    const off = ctx.origin.offset;
    // the fence: an arc from the previous post to this one
    if (S && Number.isFinite(r.px)) {
      _a.set(r.px - off.x, 0, r.pz - off.z);
      _a.y = h.ground(_a.x, _a.z) + 7;
      _b.copy(p);
      _b.y += 7;
      S.arc(_a, _b, 1.4, 0.5);
    }
    const ready = h.clock - r.lastBolt >= 1 / Math.max(0.2, WRATH.boltRate);
    let ok = false;
    if (S && (ready || last)) {
      ok = S.strike({ to: p, superbolt: last, source: SRC });
      if (ok) r.lastBolt = h.clock;
    }
    if (!ok && (ready || last || !S)) {
      // fallback (no E03 / no free bolt): a crack of electricity on the ground
      ctx.damage?.apply({ position: p, radius: 9, impulse: 3, kind: 'electric', damage: last ? 900 : 260, source: 'wrath.lightning' });
      ctx.fx.flash?.(p.x, p.y + 6, p.z, last ? 30 : 12, 6, 120);
      ctx.fx.sparks(p, _up, last ? 3 : 1.5);
      if (!S) r.lastBolt = h.clock;
    }
    r.px = p.x + off.x;
    r.pz = p.z + off.z;
  },
};

// ─────────────────────────────── 4 · Meteor stitch ───────────────────────────────
interface MeteorApi {
  drop(o: { target: THREE.Vector3; size?: string; from?: number; angle?: number; eta?: number; breakup?: boolean; source?: string }): number;
  readonly flyingCount: number;
}
const meteors = (h: PowerHost) => (h.ctx.features as { meteors?: MeteorApi }).meteors;
const METEORS: PowerImpl = {
  spacing: (r) => Math.max(WRATH.meteorStep, r.st.width * 0.8),
  lead: (r, h) => (meteors(h) ? WRATH.meteorLead * r.st.speed : 0),
  at(r, h, p, tan, _last, eta) {
    const M = meteors(h);
    const w = r.st.width;
    if (M) {
      const cap = h.phone ? WRATH.meteorCapPhone : WRATH.meteorCap;
      if (M.flyingCount >= cap) return; // the stitch skips a beat
      const size = w < 25 ? 'small' : w < 55 ? 'big' : 'giant';
      // they come in along the line, from behind its start (compass heading of travel + 180)
      const heading = (Math.atan2(tan.x, -tan.z) * 180) / Math.PI;
      const id = M.drop({ target: p, size, from: (heading + 180 + 360) % 360, angle: 52, eta: Math.max(1.6, eta), breakup: false, source: SRC });
      if (id) return;
    }
    blast(h, p, Math.max(6, w * 0.5), 'wrath.meteor');
    h.ctx.craters?.add({ position: p, radius: Math.max(3, w * 0.35), source: 'chaos.meteor', fire: true });
  },
};

// ─────────────────────────────── 5 · Tornado path ───────────────────────────────
interface TornadoApi {
  spawn(o: { at: THREE.Vector3; size?: string; fire?: boolean; yaw?: number; source?: string }): number;
  steer(ax: number, az: number, id?: number): boolean;
  end(id?: number): number;
  positionOf(id: number, out: THREE.Vector3): THREE.Vector3 | null;
  readonly count: number;
}
const tornado = (h: PowerHost) => (h.ctx.features as { tornado?: TornadoApi }).tornado;
const TORNADO: PowerImpl = {
  spacing: () => 1e9,
  start(r, h, p, tan) {
    const T = tornado(h);
    const cap = h.phone ? WRATH.tornadoCapPhone : WRATH.tornadoCap;
    const w = r.st.width;
    if (T && T.count < cap) {
      const fire = r.batch.fire || (h.ctx.fire?.at(p.x, p.z) ?? 0) > 0;
      r.id = T.spawn({ at: p, size: w < 20 ? 'small' : w < 45 ? 'big' : 'monster', fire, yaw: Math.atan2(tan.x, tan.z), source: SRC });
    }
    if (!(r.id > 0)) {
      // no F07 (or the cap): a force wall walks the path instead
      r.power = 'force';
      FORCE.start?.(r, h, p, tan);
    }
  },
  at() {
    /* steering happens in head() */
  },
  head(r, h, p) {
    if (h.clock - r.headT < 0.2) return;
    r.headT = h.clock;
    const T = tornado(h);
    if (!T) return;
    const off = h.ctx.origin.offset;
    T.steer(p.x + off.x, p.z + off.z, r.id);
  },
  wait(r, h) {
    const T = tornado(h);
    if (!T || !T.positionOf(r.id, _c)) {
      r.state = 3; // gone (ended by someone else): this runner is over
      return false;
    }
    evalHead(r, h, _a);
    const d = Math.sqrt((_c.x - _a.x) ** 2 + (_c.z - _a.z) ** 2);
    if (r.s >= r.st.len) {
      // at the end: keep steering onto the last point until it gets there (or 12 s)
      r.endT += h.ctx.engine.realDt;
      return d > 25 && r.endT < 12;
    }
    return d > WRATH.tornadoLag;
  },
  end(r, h) {
    if (r.id > 0) tornado(h)?.end(r.id);
  },
};

/** The head point (LOCAL) of a runner. */
let evalHeadFn: ((r: Runner, out: THREE.Vector3) => void) | null = null;
export function setEvalHead(fn: (r: Runner, out: THREE.Vector3) => void): void {
  evalHeadFn = fn;
}
function evalHead(r: Runner, _h: PowerHost, out: THREE.Vector3): void {
  evalHeadFn?.(r, out);
}

// ─────────────────────────────── 6 · Force wall ───────────────────────────────
interface ShockApi {
  spawn(o: { position: THREE.Vector3; tier?: string; strength?: number; source?: string; damage?: boolean; pure?: boolean }): number;
}
const shock = (h: PowerHost) => (h.ctx.features as { shockwave?: ShockApi }).shockwave;
const FORCE: PowerImpl = {
  spacing: () => WRATH.forceStep,
  start(r, h, p) {
    h.sound('whoosh', p, 1);
  },
  at(r, h, p, tan, last) {
    const ctx = h.ctx;
    const w = r.st.width;
    _a.copy(p);
    _a.y += 1.5;
    const dv = WRATH.forceImpulse / 50; // m/s at the line
    ctx.damage?.apply({ position: _a, radius: w * 0.6, impulse: dv, kind: 'shake', damage: 40, source: 'wrath.force', falloff: 'smooth' });
    ctx.physics.applyRadialImpulse(_a, w * 0.6, dv * 0.8, G.PLAYER, 0.25);
    (ctx.npcs as unknown as NpcBlast).ragdollBlast?.(_a, w * 0.6, dv);
    ctx.fx.dust(_a, 1.4 + w * 0.04, 0xf4f8ff);
    h.contact(r, _a);
    if (r.k % 6 === 3) shock(h)?.spawn({ position: _a, tier: 'small', strength: 0.6, damage: false, source: 'wrath.force' });
    if (last) {
      const S = shock(h);
      if (S) S.spawn({ position: _a, tier: w > 30 ? 'huge' : 'medium', strength: 1, damage: false, pure: true, source: 'wrath.force' });
      else ctx.fx.dust(_a, 5, 0xf4f8ff);
      h.quake(_a, 0.7);
    }
    void tan;
  },
  head(r, h, p) {
    if (h.clock - r.headT < 0.25) return;
    r.headT = h.clock;
    h.sound('whoosh', p, 0.4);
  },
};

// ─────────────────────────────── 7 · Sinkholes ───────────────────────────────
const SINK: PowerImpl = {
  spacing: (r) => Math.max(WRATH.sinkStep, r.st.width * 1.2),
  at(r, h, p) {
    const ctx = h.ctx;
    const w = r.st.width;
    const off = ctx.origin.offset;
    const ax = p.x + off.x;
    const az = p.z + off.z;
    const terrain = ctx.terrain as { addModifier?(m: object): number } | undefined;
    if (terrain?.addModifier && r.batch.mods < WRATH.maxMods && !h.flat(ax, az)) {
      r.batch.mods++;
      terrain.addModifier({ kind: 'crater', ax, az, r: w * 0.5, depth: WRATH.sinkDepth, rim: 0, source: 'wrath sinkhole' });
    } else {
      ctx.craters?.add({ position: p, radius: Math.max(4, w * 0.5), depth: WRATH.sinkDepth, rim: 0.3, cut: true, source: 'wrath.sinkhole' });
    }
    ctx.damage?.apply({ position: p, radius: w * 0.55, impulse: 0, kind: 'crush', damage: 1800, source: 'wrath.sinkhole', push: false });
    // wake what stands there so it drops into the hole
    ctx.physics.applyRadialImpulse(p, w * 0.55, 0.6, G.PLAYER | G.PARKED | G.DEBRIS | G.PROP, 0);
    _a.copy(p);
    _a.y += 2;
    ctx.fx.dust(_a, 2.5 + w * 0.06, 0x7a5a3a);
    ctx.fx.smoke(_a, 1.2);
    h.quake(p, 0.45);
    h.sound('thud', p, 0.9);
  },
};

// ─────────────────────────────── 8 · Airstrike ───────────────────────────────
interface AirstrikeApi {
  artillery(o: { points: readonly { ax: number; az: number }[]; name: string }): string;
}
const AIRSTRIKE: PowerImpl = {
  spacing: (r, h) => ((h.ctx.features as { airstrikes?: AirstrikeApi }).airstrikes && r.id > 0 ? 1e9 : WRATH.strikeStep),
  start(r, h) {
    const A = (h.ctx.features as { airstrikes?: AirstrikeApi }).airstrikes;
    if (!A) return;
    // one barrage per straight run (turns > 25° split it)
    const st = r.st;
    const p = st.pts;
    let run: { ax: number; az: number }[] = [{ ax: p[0], az: p[1] }];
    let calls = 0;
    let fails = 0;
    const flush = () => {
      if (run.length >= 2 || st.n === 1) {
        calls++;
        if (A.artillery({ points: run, name: 'Wrath' }).startsWith('error')) fails++;
      }
    };
    for (let i = 1; i < st.n; i++) {
      run.push({ ax: p[i * 2], az: p[i * 2 + 1] });
      if (i < st.n - 1) {
        const ax = p[i * 2] - p[i * 2 - 2];
        const az = p[i * 2 + 1] - p[i * 2 - 1];
        const bx = p[i * 2 + 2] - p[i * 2];
        const bz = p[i * 2 + 3] - p[i * 2 + 1];
        const c = (ax * bx + az * bz) / ((Math.sqrt(ax * ax + az * az) * Math.sqrt(bx * bx + bz * bz)) || 1);
        if (c < 0.9) {
          flush();
          run = [{ ax: p[i * 2], az: p[i * 2 + 1] }];
        }
      }
    }
    if (st.n === 1) run.push({ ax: p[0] + 1, az: p[1] });
    flush();
    r.id = calls > fails ? 1 : 0;
  },
  at(r, h, p, _tan, _last) {
    if (r.id > 0) return; // the batteries walk it themselves
    blast(h, p, 14, 'wrath.airstrike');
    h.quake(p, 0.4);
  },
};

export const IMPLS: Record<PowerId, PowerImpl> = {
  rift: RIFT,
  fire: FIRE,
  lightning: LIGHTNING,
  meteors: METEORS,
  tornado: TORNADO,
  force: FORCE,
  sinkholes: SINK,
  airstrike: AIRSTRIKE,
};
