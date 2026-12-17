import * as THREE from 'three';
import { CONFIG } from '../../config';
import { reportError } from '../../core/debugOverlay';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import type { SkyOverrideHandle } from '../../world/env/skyOverride';
import { newWaterInfo } from '../../terrain/gen/water';
import type { DamageInput, DestructibleHandle } from '../damage/types';
import { playerBody } from '../god-strings/Ends';
import { Bodies } from './Bodies';
import { DF, type Strength } from './config';
import { Frost } from './Frost';
import { Front } from './Front';
import { IceWave } from './IceWave';
import { chunkGeometry, makeShellIce, makeSolidIce, makeWaveIce, shellGeometry } from './material';
import { SeaIce } from './SeaIce';
import { Chunks } from './Shatter';
import { ShipLock } from './ShipLock';
import { boomSound, crack, dripSound, frontSound, shatterSound } from './sound';

/**
 * T4-N09 · Deep Freeze (the system). Phases: idle → front (the frost front grows from C at 80 / 250 m/s to R) →
 * frozen (holds until thaw) → thaw (30 s: the ice retreats from the edge inward, bodies come back edge-first, the
 * wave cracks and finishes its break) or flash thaw (everything frozen shatters within 2 s, the ice goes in 5 s).
 * Inside the front: the `deepfreeze` sky preset, snow cover (GLOBAL uSnow / uSnowLine, written after env), the frozen
 * sea (SeaIce), frozen bodies (Bodies) + people (C03 / NPC ice statues), brittle towers (D01 × 3 on buildings, windows
 * burst on the first hit), lava crusting (E01), a live tsunami frozen into an ice wave (IceWave, E04 freeze/resume).
 * Centre C is ABSOLUTE; everything here is origin safe (LOCAL caches shift on originShift).
 */

export type FreezePhase = 'idle' | 'front' | 'frozen' | 'thaw';

export interface FreezeStatus {
  phase: FreezePhase;
  strength: Strength;
  flash: boolean;
  radius: number;
  R: number;
  centre: { x: number; z: number } | null;
  frozen: number;
  shattered: number;
  released: number;
  people: number;
  chunks: number;
  seaTiles: number;
  ridges: number;
  ships: number;
  sea: boolean;
  freezePeople: boolean;
  wave: { state: string; height: number; length: number; armed: boolean };
}

const _p = new THREE.Vector3();
const _q = new THREE.Vector3();
const _t = { x: 0, y: 0, z: 0 };
const WI = newWaterInfo();
const _w = { x: 0, y: 0, z: 0 };
const DUST = { kind: 'snow', density: 0.7, color: 0xffffff };
const BUILDING_ONLY = (h: DestructibleHandle): boolean => h.spec.kind !== 'building' && h.spec.kind !== 'structure';
const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);

interface Brittle {
  x: number;
  y: number;
  z: number;
  r: number;
  impulse: number;
  damage: number;
  kind: DamageInput['kind'];
}

export class DeepFreeze implements FeatureSystem {
  readonly name = 'deepfreeze';
  phase: FreezePhase = 'idle';
  strength: Strength = 'freeze';
  flash = false;
  // front (ABSOLUTE centre, ground y)
  cax = 0;
  caz = 0;
  cy = 0;
  f = 0;
  R = 3000;
  speed = 80;
  private t = 0;
  private holdT = 0;
  private thawT = 0;
  private thawS = 30;
  private fAtThaw = 0;
  private amount = 0;
  /** chaos: thaw by itself after this many seconds (−1 = never) */
  autoThaw = -1;
  // parts
  front!: Front;
  sea!: SeaIce;
  bodies!: Bodies;
  chunks!: Chunks;
  wave!: IceWave;
  frost!: Frost;
  ships!: ShipLock;
  private solidMat: THREE.MeshStandardMaterial | null = null;
  private shellMat: THREE.MeshStandardMaterial | null = null;
  private waveMat: THREE.MeshStandardMaterial | null = null;
  private chunkGeo: THREE.BufferGeometry | null = null;
  private shellGeo: THREE.BufferGeometry | null = null;
  // env
  private sky: SkyOverrideHandle | null = null;
  private skyW = -1;
  private snowK = 0;
  // timers
  private scanT = 0;
  private peopleT = 0;
  private soundT = 0;
  private waveT = 0;
  private crustT = 0;
  private shipT = 0;
  private iceT = 10;
  private dripT = 0;
  private hornCd = 0;
  private lastPeople = { x: 1e9, z: 1e9, t: -99 };
  people = 0;
  private clock = 0;
  // the scripted wave
  private armed: { id: number; tax: number; taz: number; t: number } | null = null;
  private crestBuf = new Float64Array(256 * 7);
  // brittle queue (handled in update)
  private brittle: Brittle[] = [];
  private offs: (() => void)[] = [];
  chip: { refresh?(): void } | null = null;

  constructor(readonly ctx: GameContext) {}

  init(): void {
    const ctx = this.ctx;
    this.solidMat = makeSolidIce();
    this.shellMat = makeShellIce();
    this.waveMat = makeWaveIce(ctx);
    this.chunkGeo = chunkGeometry();
    this.shellGeo = shellGeometry();
    this.chunks = new Chunks(ctx, this.chunkGeo, this.solidMat);
    ctx.engine.scene.add(this.chunks.pool.object);
    this.bodies = new Bodies(ctx, this.shellGeo, this.shellMat, this.chunks);
    ctx.engine.scene.add(this.bodies.pool.object);
    this.bodies.onShatter = (x, y, z, r) => this.onBodyShatter(x, y, z, r);
    this.sea = new SeaIce(ctx, this.chunkGeo, this.solidMat);
    this.sea.init();
    this.front = new Front(ctx);
    this.front.init();
    this.wave = new IceWave(ctx, this.waveMat, this.chunks);
    this.frost = new Frost(ctx);
    this.ships = new ShipLock(ctx, this.sea, this.chunks);
    // the wave material has its own attributes (aThin, colours): warm it with a matching geometry
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(9), 3));
    g.setAttribute('normal', new THREE.BufferAttribute(new Float32Array(9), 3));
    g.setAttribute('color', new THREE.BufferAttribute(new Float32Array(9), 3));
    g.setAttribute('aThin', new THREE.BufferAttribute(new Float32Array(3), 1));
    warmMaterials(ctx, [{ material: this.waveMat, geometry: g, shadow: true }]);
    const ev = ctx.events;
    this.offs.push(
      ev.on('originShift', ({ delta }) => {
        this.bodies.onOriginShift(delta.x, delta.z);
        this.chunks.onOriginShift(delta.x, delta.z);
        this.ships.onOriginShift(delta.x, delta.z);
        this.lastPeople.x -= delta.x;
        this.lastPeople.z -= delta.z;
        for (const b of this.brittle) {
          b.x -= delta.x;
          b.z -= delta.z;
        }
      }),
      ev.on('damage.hit', (e) => this.onDamage(e.input)),
      ev.on('horn', (e) => {
        if (e.on) this.horn();
      }),
      ev.on('physicsBudget.cleanup', () => this.cleanup()),
    );
  }

  get running(): boolean {
    return this.phase !== 'idle';
  }

  // ─────────────────────────────── control ───────────────────────────────

  /** Start (or restart) a freeze at a LOCAL point. f0 = starting front radius (the scripted wave starts it wide). */
  start(st: Strength, at: THREE.Vector3, f0 = 0): string {
    const ctx = this.ctx;
    const S = DF.strengths[st] ?? DF.strengths.freeze;
    if (this.phase !== 'idle') this.stopNow(false);
    const o = ctx.origin.offset;
    this.strength = st;
    this.cax = at.x + o.x;
    this.caz = at.z + o.z;
    let gy = at.y;
    try {
      gy = ctx.world.groundHeightAt(at.x, at.z);
    } catch {
      /* keep */
    }
    this.cy = Number.isFinite(gy) ? Math.max(gy, CONFIG.world.waterLevel) : 0;
    this.R = S.R;
    this.speed = S.speed;
    this.f = Math.min(this.R, Math.max(0, f0));
    this.t = 0;
    this.holdT = 0;
    this.flash = false;
    this.phase = 'front';
    this.amount = 0;
    this.people = 0;
    this.lastPeople.t = -99;
    this.bodies.resetSpent();
    this.sea.active = true;
    this.sea.cax = this.cax;
    this.sea.caz = this.caz;
    this.sea.f = this.f;
    this.sea.amount = 0;
    const env = ctx.env;
    try {
      if (!this.sky) this.sky = env.pushSkyOverride?.('deepfreeze', 0.2, 2) ?? null;
      this.skyW = -1;
      env.addFlash?.(0.35, 0.8, '#e6f4ff');
    } catch (err) {
      reportError('[deepfreeze] sky', err);
    }
    _p.set(at.x, this.cy, at.z);
    boomSound(ctx, _p, 1.4);
    crack(ctx, _p, 1.2);
    ctx.events.emit('deepfreeze.phase', { phase: 'front', strength: st });
    try {
      ctx.director?.request({ position: _p.clone().setY(this.cy + 40), kind: 'deepfreeze', prefer: 'wide', duration: 5, radius: Math.min(900, this.R * 0.5), score: 6 });
    } catch {
      /* optional */
    }
    const name = st === 'snap' ? 'COLD SNAP' : st === 'iceage' ? 'ICE AGE' : 'DEEP FREEZE';
    return `ok: ${name}: the frost front leaves ${Math.round(Math.sqrt((at.x - ctx.engine.camera.position.x) ** 2 + (at.z - ctx.engine.camera.position.z) ** 2))} m from you at ${this.speed} m/s, ${(this.R / 1000).toFixed(1)} km wide`;
  }

  /** Thaw over DF.thawS (flash = everything frozen shatters within 2 s and the ice goes in 5 s). */
  thaw(flash = false): string {
    if (this.phase === 'idle') return 'error: nothing is frozen';
    if (this.phase === 'thaw' && (this.flash || !flash)) return 'ok: already thawing';
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    this.phase = 'thaw';
    this.flash = flash;
    this.thawT = 0;
    this.thawS = flash ? 5 : Math.max(4, DF.thawS);
    this.fAtThaw = Math.max(1, this.f);
    this.armed = null;
    const me = this.playerPos(_p);
    if (flash) {
      try {
        ctx.env.addFlash?.(1.4, 0.7, '#f0faff');
        ctx.game.slowMo(0.45, 1.4);
      } catch {
        /* optional */
      }
      this.bodies.shatterAll(me.x, me.z, Math.max(0.3, DF.flashS));
      try {
        ctx.ragdolls?.thawWithin?.(me, Math.max(800, this.f), true);
      } catch {
        /* optional */
      }
      if (this.wave.state === 'frozen') this.wave.startCrack(0.45);
      this.ships.thaw(null);
      shatterSound(ctx, me, 2);
      boomSound(ctx, me, 1.5);
      // towers shed a facade layer of ice: windows burst around you
      try {
        ctx.glass?.shatterSphere(me, Math.min(this.f, 500), { speed: 340 });
      } catch {
        /* optional */
      }
    } else {
      const cx = this.cax - o.x, cz = this.caz - o.z;
      const F = this.fAtThaw;
      const S = this.thawS;
      // edge first, inward: a body at distance d is released when the retreating edge reaches it
      this.bodies.thawAll((x, z) => {
        const d = Math.sqrt((x - cx) ** 2 + (z - cz) ** 2);
        return S * clamp01(1 - d / F) * 0.95 + Math.random() * 0.4;
      });
      if (this.wave.state === 'frozen') this.waveCrackAt = S * 0.35;
      this.ships.thaw((x, z) => S * clamp01(1 - Math.sqrt((x - cx) ** 2 + (z - cz) ** 2) / F) * 0.95);
      creakSoundAt(ctx, me);
    }
    ctx.events.emit('deepfreeze.phase', { phase: 'thaw', strength: this.strength });
    return flash ? 'ok: FLASH THAW: everything frozen shatters' : `ok: thawing over ${Math.round(this.thawS)} s (the ice retreats from the edge, the wave lets go)`;
  }

  private waveCrackAt = -1;

  /** Everything back at once (cleanup / a new freeze): no fx. */
  stopNow(fx = false): void {
    this.bodies.releaseAll();
    this.ships.releaseAll();
    if (this.wave.state !== 'none' && this.wave.state !== 'gone') this.releaseWave(fx);
    this.wave.clear();
    try {
      if (this.phase !== 'idle') this.ctx.ragdolls?.thawWithin?.(this.playerPos(_p), Math.max(800, this.f), false);
    } catch {
      /* optional */
    }
    this.end();
  }

  private end(): void {
    try {
      if (this.ctx.features.maw?.frozen) this.ctx.features.maw.freeze(false);
    } catch {
      /* optional */
    }
    this.phase = 'idle';
    this.flash = false;
    this.f = 0;
    this.amount = 0;
    this.armed = null;
    this.waveCrackAt = -1;
    this.sea.active = false;
    this.sea.amount = 0;
    this.front.set(0, 0, 0, 0, 0);
    if (this.sky) {
      try {
        this.ctx.env.setParticleOverride?.(null);
        this.ctx.env.releaseSkyOverride?.(this.sky, 4);
      } catch {
        /* optional */
      }
      this.sky = null;
    }
    this.ctx.events.emit('deepfreeze.phase', { phase: 'idle', strength: this.strength });
  }

  cleanup(): void {
    this.stopNow(false);
    this.chunks.clear(true);
  }

  /** `deepfreeze wave`: a tsunami from `offshore` m out to sea, frozen as its crest reaches the LOCAL beach point. */
  freezeTheWave(at: THREE.Vector3): string {
    const ctx = this.ctx;
    const ts = ctx.features.tsunami;
    if (!ts?.spawn || !ts.liveIds || !ts.crest || !ts.freeze) return 'error: E04 tsunami not loaded';
    const o = ctx.origin.offset;
    const tax = at.x + o.x, taz = at.z + o.z;
    // the deepest water ~2 km out, on 24 bearings
    let best = -1, bx = 0, bz = 0;
    const W = WI;
    for (const dist of [DF.waveOffshore, DF.waveOffshore * 1.5, DF.waveOffshore * 0.7, DF.waveOffshore * 2.5]) {
      for (let k = 0; k < 24; k++) {
        const a = (k / 24) * Math.PI * 2;
        const x = at.x + Math.cos(a) * dist, z = at.z + Math.sin(a) * dist;
        try {
          const I = ctx.terrain?.waterInfo?.(x, z, W);
          if (I && (I.kind === 'sea' || I.kind === 'lake') && I.depth > 25 && I.depth > best) {
            best = I.depth;
            bx = x;
            bz = z;
          }
        } catch {
          /* no terrain */
        }
      }
      if (best > 0) break;
    }
    if (best < 0) return 'error: no sea ≥ 25 m deep within 5 km of that point (try `deepfreeze wave at beach`)';
    const before = new Set(ts.liveIds());
    const r = ts.spawn({ x: bx, z: bz, A0: DF.waveA0, R0: 60, source: 'deepfreeze' });
    if (r.startsWith('error')) return r;
    const ids = ts.liveIds();
    let id = -1;
    for (const i of ids) if (!before.has(i)) id = i;
    if (id < 0) id = ids[ids.length - 1] ?? -1;
    if (id < 0) return 'error: the tsunami did not start';
    this.armed = { id, tax, taz, t: 0 };
    const eta = Math.round(Math.sqrt((bx - at.x) ** 2 + (bz - at.z) ** 2) / 60);
    return `ok: a ${DF.waveA0} m tsunami is coming (~${eta} s): it freezes the moment its crest reaches the beach`;
  }

  // ─────────────────────────────── events ───────────────────────────────

  private onDamage(I: Readonly<DamageInput>): void {
    if (this.phase === 'idle') return;
    if (I.source && I.source.startsWith('deepfreeze')) return;
    const p = I.position;
    const r = Math.max(0.5, I.radius || 0);
    // frozen bodies in range shatter (everything frozen is brittle)
    this.bodies.shatterWithin(p.x, p.y, p.z, r + 1, I.kind === 'explosion' ? 12 : 6, 0.004);
    // the ice wave takes it
    if (this.wave.state === 'frozen' && this.wave.hit(p.x, p.z, (I.damage ?? 0) || I.impulse || 0)) this.wave.startCrack(1.2);
    // brittle towers (only inside the ice, not while thawing out)
    if ((this.phase === 'front' || this.phase === 'frozen') && this.brittle.length < 12 && DF.brittleK > 0 && this.insideLocal(p.x, p.z)) {
      this.brittle.push({ x: p.x, y: p.y, z: p.z, r, impulse: I.impulse || 0, damage: I.damage ?? 0, kind: I.kind });
    }
  }

  private horn(): void {
    if (this.phase !== 'front' && this.phase !== 'frozen') return;
    if (this.hornCd > 0) return;
    const me = this.playerPos(_p);
    if (!this.insideLocal(me.x, me.z)) return;
    this.hornCd = 1.2;
    const R = DF.hornR;
    const n = this.bodies.shatterWithin(me.x, me.y, me.z, R, 7, 0.012);
    try {
      this.ctx.ragdolls?.thawWithin?.(me, R, true);
    } catch {
      /* optional */
    }
    crack(this.ctx, me, 1.1);
    // a ring of ice spray round you
    let gy = me.y - 0.6;
    try {
      gy = this.ctx.world.groundHeightAt(me.x, me.z);
    } catch {
      /* keep */
    }
    const top = this.sea.topAt(me.x, me.z);
    if (top === top) gy = Math.max(gy, top);
    for (let k = 0; k < 10; k++) {
      const a = (k / 10) * Math.PI * 2;
      this.chunks.burst(me.x + Math.cos(a) * R * 0.6, gy + 0.3, me.z + Math.sin(a) * R * 0.6, 0.8, 5, Math.cos(a) * 6, 4, Math.sin(a) * 6, gy, 0.6);
    }
    if (n) this.ctx.events.emit('toast', { text: `❄ CRACK! ${n} frozen thing${n === 1 ? '' : 's'} shattered`, ms: 1600 });
  }

  private onBodyShatter(x: number, y: number, z: number, r: number): void {
    // frozen people next to a burst go too (statues tip over and shatter)
    try {
      _q.set(x, y, z);
      this.ctx.ragdolls?.thawWithin?.(_q, r + DF.chainGap, true);
    } catch {
      /* optional */
    }
  }

  // ─────────────────────────────── loop ───────────────────────────────

  update(dt: number): void {
    this.clock += dt;
    this.hornCd = Math.max(0, this.hornCd - dt);
    const ctx = this.ctx;
    try {
      this.chunks.update(dt);
      this.bodies.update(dt);
      this.ships.update(dt);
    } catch (err) {
      reportError('[deepfreeze] bodies', err);
    }
    if (this.armed) this.armedTick(dt);
    const me = this.playerPos(_p);
    if (this.phase === 'idle') {
      this.sea.update(dt, me.x, me.z, me.y);
      this.frost.update(ctx.engine.realDt, 0, 0);
      return;
    }
    this.t += dt;
    const o = ctx.origin.offset;
    const lcx = this.cax - o.x, lcz = this.caz - o.z;
    // front
    if (this.phase === 'front') {
      this.f = Math.min(this.R, this.f + this.speed * dt);
      if (this.f >= this.R) {
        this.phase = 'frozen';
        this.holdT = 0;
        ctx.events.emit('deepfreeze.phase', { phase: 'frozen', strength: this.strength });
      }
      this.amount = Math.min(1, this.amount + dt / 2.5);
    } else if (this.phase === 'frozen') {
      this.holdT += dt;
      if (this.autoThaw > 0 && this.holdT >= this.autoThaw) {
        this.autoThaw = -1;
        this.thaw(false);
      }
    }
    let thawK = 0;
    if (this.phase === 'thaw') {
      this.thawT += dt;
      thawK = clamp01(this.thawT / this.thawS);
      // the ice retreats from the edge inward
      this.f = this.fAtThaw * (1 - thawK);
      if (this.waveCrackAt >= 0 && this.thawT >= this.waveCrackAt) {
        this.waveCrackAt = -1;
        this.wave.startCrack(2.2);
      }
      if (!this.flash) {
        this.dripT -= dt;
        if (this.dripT <= 0) {
          this.dripT = 0.08 + Math.random() * 0.08;
          this.bodies.drip();
          if (this.bodies.count && Math.random() < 0.3) dripSound(ctx);
        }
        if (thawK > 0.3 && thawK - dt / this.thawS <= 0.3) {
          try {
            ctx.ragdolls?.thawWithin?.(me, Math.max(800, this.fAtThaw), false);
          } catch {
            /* optional */
          }
        }
      }
      if (thawK >= 1 && this.wave.state !== 'cracking') {
        if (this.wave.state === 'frozen') this.releaseWave(true);
        this.bodies.releaseAll();
        this.ships.releaseAll();
        this.end();
        this.frost.update(ctx.engine.realDt, 0, 0);
        return;
      }
    }
    // the wave
    const wr = this.wave.update(dt, me.x, me.z);
    if (wr === 'release') this.releaseWave(true);
    // the sea
    this.sea.cax = this.cax;
    this.sea.caz = this.caz;
    this.sea.f = this.f;
    this.sea.amount = this.amount;
    this.sea.update(dt, me.x, me.z, me.y);
    // inside-ness of the player (sky, snow, frost)
    const dP = Math.sqrt((me.x - lcx) ** 2 + (me.z - lcz) ** 2);
    const inside = dP < this.f ? 1 : clamp01(1 - (dP - this.f) / 2500);
    const fade = this.phase === 'thaw' ? 1 - thawK : this.amount;
    // sky
    const w = Math.round(inside * fade * 20) / 20;
    if (this.sky && w !== this.skyW) {
      this.skyW = w;
      try {
        ctx.env.setSkyOverrideWeight?.(this.sky, Math.max(0.05, w));
        // diamond dust: the ambient particle cloud turns to glittering ice crystals
        ctx.env.setParticleOverride?.(w > 0.05 ? DUST : null, w);
      } catch {
        /* optional */
      }
    }
    // snow cover (after env wrote its own this frame)
    const sk = (dP < this.f ? 1 : clamp01(1 - (dP - this.f) / 300)) * fade;
    this.snowK += (sk - this.snowK) * Math.min(1, dt * 1.5);
    if (this.snowK > 0.002) {
      const G = GLOBAL_UNIFORMS;
      G.uSnow.value = Math.max(G.uSnow.value, this.snowK);
      G.uSnowLine.value = Math.min(G.uSnowLine.value, THREE.MathUtils.lerp(G.uSnowLine.value, -80, this.snowK));
    }
    // the wall
    const wallA = this.phase === 'front' ? Math.min(1, this.t / 0.6) : this.phase === 'frozen' ? Math.max(0, 1 - this.holdT / 4) : 0;
    this.front.set(lcx, this.cy, lcz, this.f, wallA);
    // the front's roar near you
    this.soundT -= dt;
    if (this.soundT <= 0) {
      this.soundT = 0.33;
      if (this.phase === 'front') frontSound(ctx, clamp01(1 - Math.abs(dP - this.f) / 450));
    }
    // frost on your glass
    const mode = ctx.game.mode;
    if (mode === 'plane' && dP < this.f && fade > 0.5) this.icing(dt, me);
    this.frost.update(ctx.engine.realDt, dP < this.f && (mode === 'car' || mode === 'plane') ? fade : 0, this.playerSpeed());
    if (this.phase === 'front' || this.phase === 'frozen') {
      // bodies the front holds
      this.scanT -= dt;
      if (this.scanT <= 0) {
        this.scanT = DF.tick;
        if (dP < this.f + DF.scanR) {
          const f2 = this.f * this.f;
          const n = this.bodies.scan(me.x, me.y, me.z, DF.scanR, DF.perTick, (x, z) => (x - lcx) * (x - lcx) + (z - lcz) * (z - lcz) < f2);
          if (n > 0 && Math.random() < 0.5) crack(ctx, me, 0.35);
        }
      }
      // people
      this.peopleT -= dt;
      if (this.peopleT <= 0) {
        this.peopleT = 1;
        this.freezePeople(me, dP);
      }
      // a live tsunami inside the front freezes into an ice wave
      this.waveT -= dt;
      if (this.waveT <= 0) {
        this.waveT = 0.5;
        if (this.wave.state === 'none' || this.wave.state === 'gone') this.catchWave(me, lcx, lcz);
      }
      // ships locked in the ice
      this.shipT -= dt;
      if (this.shipT <= 0) {
        this.shipT = 1;
        if (DF.sea) {
          const fr2 = this.f * this.f;
          this.ships.scan(me.x, me.z, (ax, az) => (ax - this.cax) ** 2 + (az - this.caz) ** 2 < fr2);
        }
      }
      // lava crusts over (E01)
      this.crustT -= dt;
      if (this.crustT <= 0) {
        this.crustT = 2;
        try {
          const er = ctx.features.eruption as unknown as { crust?(ax: number, az: number, r: number): number } | undefined;
          er?.crust?.(this.cax, this.caz, this.f);
          // the Maw freezes into an ice bowl (a skate park)
          const maw = ctx.features.maw;
          if (maw?.alive && !maw.frozen && (maw.ax - this.cax) ** 2 + (maw.az - this.caz) ** 2 < this.f * this.f && maw.freeze(true)) {
            ctx.events.emit('toast', { text: '❄ The Maw froze solid: an ice bowl. Skate it.', ms: 3200 });
          }
        } catch {
          /* optional */
        }
      }
      // brittle towers: the extra damage
      this.brittleTick();
    } else this.brittle.length = 0;
  }

  /** Your plane in the freeze: lift × 0.85 below 3 km, and every 10 s a 10 % chance the pitot / avionics ice up. */
  private icing(dt: number, me: THREE.Vector3): void {
    const ctx = this.ctx;
    let gy = 0;
    try {
      gy = ctx.world.groundHeightAt(me.x, me.z);
    } catch {
      /* keep */
    }
    if (me.y - gy > DF.icingCeil) return;
    const b = playerBody(ctx);
    if (!b || b.isFixed()) return;
    try {
      const v = b.linvel(_t);
      const sp = Math.sqrt(v.x * v.x + v.z * v.z);
      // lift is ~weight in level flight: take icingLift of it away, faded in with airspeed (no push on the ground)
      const k = Math.min(1, Math.max(0, (sp - 30) / 40));
      if (k > 0) {
        _w.y = -DF.icingLift * b.mass() * 9.81 * dt * k;
        b.applyImpulse(_w, true);
      }
    } catch {
      /* optional */
    }
    this.iceT -= dt;
    if (this.iceT <= 0) {
      this.iceT = 10;
      if (Math.random() < DF.icingChance) {
        try {
          ctx.planes.blackout?.(3.5);
        } catch {
          /* optional */
        }
        ctx.events.emit('toast', { text: '❄ ICING: the pitot froze, the screens are out', ms: 2400 });
        crack(ctx, me, 0.5);
      }
    }
  }

  private brittleTick(): void {
    const dmg = this.ctx.damage;
    let k = 0;
    while (this.brittle.length && k < 4) {
      const b = this.brittle.shift()!;
      k++;
      if (!dmg) continue;
      try {
        const K = DF.brittleK;
        const pos = new THREE.Vector3(b.x, b.y, b.z);
        dmg.apply({
          position: pos,
          radius: b.r,
          impulse: b.impulse * K,
          damage: b.damage > 0 ? b.damage * K : undefined,
          kind: b.kind,
          source: 'deepfreeze.brittle',
          skip: BUILDING_ONLY,
          push: false,
        });
        this.ctx.glass?.shatterAt(pos, Math.max(6, b.r * 1.5));
      } catch (err) {
        reportError('[deepfreeze] brittle', err);
      }
    }
  }

  private freezePeople(me: THREE.Vector3, dP: number): void {
    if (!DF.people) return;
    const r = Math.min(DF.peopleR, this.f - dP + DF.peopleR * 0.3);
    if (r < 10) return;
    const moved = (me.x - this.lastPeople.x) ** 2 + (me.z - this.lastPeople.z) ** 2;
    if (moved < 50 * 50 && this.clock - this.lastPeople.t < 4) return;
    this.lastPeople.x = me.x;
    this.lastPeople.z = me.z;
    this.lastPeople.t = this.clock;
    const ctx = this.ctx;
    const cap = ctx.quality.isMobile ? 24 : 64;
    try {
      this.people += ctx.npcs.freezePeople?.(me, r, 1e5, cap) ?? 0;
      this.people += ctx.ragdolls?.freezeWithin?.(me, r, 1e5) ?? 0;
    } catch (err) {
      reportError('[deepfreeze] people', err);
    }
  }

  /** Every 0.5 s: a live (unfrozen) tsunami crest inside the front near you → an ice wave. */
  private catchWave(me: THREE.Vector3, lcx: number, lcz: number): void {
    const ts = this.ctx.features.tsunami;
    if (!ts?.liveIds || !ts.crest || !ts.freeze || !ts.active) return;
    const o = this.ctx.origin.offset;
    const ax = me.x + o.x, az = me.z + o.z;
    for (const id of ts.liveIds()) {
      const n = ts.crest(id, ax, az, 3500, this.crestBuf);
      if (!n) continue;
      // nearest valid crest point inside the front
      let hit = false;
      const f2 = this.f * this.f;
      for (let i = 0; i < n && !hit; i++) {
        if (!this.crestBuf[i * 7 + 6]) continue;
        const x = this.crestBuf[i * 7] - o.x, z = this.crestBuf[i * 7 + 1] - o.z;
        if ((x - lcx) ** 2 + (z - lcz) ** 2 < f2) hit = true;
      }
      if (!hit) continue;
      this.freezeWave(id, ax, az);
      return;
    }
  }

  private freezeWave(id: number, ax: number, az: number): boolean {
    const ctx = this.ctx;
    const ts = ctx.features.tsunami;
    if (!ts?.crest || !ts.freeze) return false;
    const n = ts.crest(id, ax, az, DF.waveHalfLen * 1.6, this.crestBuf);
    if (!n || !this.wave.build(id, this.crestBuf, n, ax, az)) return false;
    ts.freeze(id);
    const o = ctx.origin.offset;
    _q.set(this.wave.cx - o.x, this.cy + this.wave.maxH * 0.6, this.wave.cz - o.z);
    crack(ctx, _q, 2);
    boomSound(ctx, _q, 1.6);
    try {
      ctx.env.addFlash?.(0.5, 0.6, '#dff3ff');
      ctx.game.slowMo(0.4, 1.6);
      ctx.director?.request({ position: _q.clone(), kind: 'deepfreeze.wave', prefer: 'side', duration: 6, radius: Math.max(120, this.wave.maxH * 4), score: 9 });
    } catch {
      /* optional */
    }
    ctx.events.emit('toast', { text: `❄ THE WAVE FROZE: a ${Math.round(this.wave.maxH)} m curl of ice, ${(this.wave.lengthM / 1000).toFixed(1)} km long. Drive the face, the barrel, the lip.`, ms: 4200 });
    ctx.events.emit('deepfreeze.wave', { state: 'frozen', height: this.wave.maxH });
    return true;
  }

  private releaseWave(fx: boolean): void {
    const ctx = this.ctx;
    const id = this.wave.waveId;
    if (fx) {
      this.wave.shatter();
      try {
        ctx.cameraRig.shake(0.35, 1.5);
      } catch {
        /* optional */
      }
    } else this.wave.clear();
    if (id >= 0) {
      try {
        ctx.features.tsunami?.resume?.(id, DF.waveResumeK);
      } catch (err) {
        reportError('[deepfreeze] resume wave', err);
      }
    }
    ctx.events.emit('deepfreeze.wave', { state: 'released', height: 0 });
  }

  /** `deepfreeze wave`: watch the armed tsunami; freeze when its crest reaches the beach point. */
  private armedTick(dt: number): void {
    const a = this.armed!;
    a.t += dt;
    if (a.t < 0.1) return;
    a.t = 0;
    const ts = this.ctx.features.tsunami;
    if (!ts?.liveIds || !ts.crest) {
      this.armed = null;
      return;
    }
    if (!ts.liveIds().includes(a.id)) {
      this.armed = null;
      this.ctx.events.emit('toast', { text: '⚠ the wave died before it reached the beach', ms: 2200 });
      return;
    }
    const n = ts.crest(a.id, a.tax, a.taz, 6000, this.crestBuf);
    let bd = Infinity;
    let surge = Infinity;
    for (let i = 0; i < n; i++) {
      const v = this.crestBuf[i * 7 + 6];
      if (!v) continue;
      const d = (this.crestBuf[i * 7] - a.tax) ** 2 + (this.crestBuf[i * 7 + 1] - a.taz) ** 2;
      if (d < bd) bd = d;
      if (v === 2 && d < surge) surge = d;
    }
    bd = Math.sqrt(bd);
    // the open crest reached the beach point, or the wave already broke on the shore near it (a wide beach)
    if (bd > DF.waveFreezeAt && Math.sqrt(surge) > 1500) return;
    this.armed = null;
    const o = this.ctx.origin.offset;
    _q.set(a.tax - o.x, 0, a.taz - o.z);
    this.start('freeze', _q, bd + 450);
    this.freezeWave(a.id, a.tax, a.taz);
  }

  // ─────────────────────────────── helpers ───────────────────────────────

  insideLocal(x: number, z: number): boolean {
    if (this.phase === 'idle') return false;
    const o = this.ctx.origin.offset;
    return (x + o.x - this.cax) ** 2 + (z + o.z - this.caz) ** 2 < this.f * this.f;
  }

  playerPos(out: THREE.Vector3): THREE.Vector3 {
    const b = playerBody(this.ctx);
    if (b) {
      const t = b.translation(_t);
      return out.set(t.x, t.y, t.z);
    }
    return out.copy(this.ctx.engine.camera.position);
  }

  private playerSpeed(): number {
    const b = playerBody(this.ctx);
    if (!b) return 0;
    const v = b.linvel(_t);
    return Math.sqrt(v.x * v.x + v.y * v.y + v.z * v.z);
  }

  status(): FreezeStatus {
    const o = this.ctx.origin.offset;
    return {
      phase: this.phase,
      strength: this.strength,
      flash: this.flash,
      radius: Math.round(this.f),
      R: this.R,
      centre: this.phase === 'idle' ? null : { x: Math.round(this.cax - o.x), z: Math.round(this.caz - o.z) },
      frozen: this.bodies.count,
      shattered: this.bodies.stats.shattered,
      released: this.bodies.stats.released,
      people: this.people,
      chunks: this.chunks.live,
      seaTiles: this.sea.stats.tiles,
      ridges: this.sea.stats.ridges,
      ships: this.ships.count,
      sea: DF.sea,
      freezePeople: DF.people,
      wave: { state: this.wave.state, height: Math.round(this.wave.maxH), length: Math.round(this.wave.lengthM), armed: !!this.armed },
    };
  }

  /** ABSOLUTE point of the frozen wave (targets), or null. */
  waveTarget(): { x: number; z: number } | null {
    if (this.wave.state !== 'frozen' && this.wave.state !== 'cracking') return null;
    return { x: this.wave.cx, z: this.wave.cz };
  }

  dispose(): void {
    for (const f of this.offs) f();
    this.offs.length = 0;
    try {
      this.stopNow(false);
    } catch {
      /* best effort */
    }
    this.bodies?.dispose();
    this.chunks?.dispose();
    this.sea?.dispose();
    this.front?.dispose();
    this.wave?.dispose();
    this.frost?.dispose();
    this.solidMat?.dispose();
    this.shellMat?.dispose();
    this.waveMat?.dispose();
    this.chunkGeo?.dispose();
    this.shellGeo?.dispose();
  }
}

function creakSoundAt(ctx: GameContext, p: THREE.Vector3): void {
  try {
    boomSound(ctx, p, 0.7);
  } catch {
    /* optional */
  }
}
