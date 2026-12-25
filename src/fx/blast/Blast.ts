import * as THREE from 'three';
import { paintBlastColor, paintColorNear, paintDust } from '../paint/hook';
import { reportError } from '../../core/debugOverlay';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { CONFIG } from '../../config';
import type { GameContext } from '../../game/contracts';
import type { DamageInput, DebrisLook } from '../../features/damage/types';
import type { ExplosionOpts, StreamerSink } from '../Explosion';
import type { FxKit } from '../kit';
import { CELL, RAMP } from '../textures';
import { count, rnd } from '../kit';
import { BLAST, type BlastTierCfg } from './config';
import { FireballMesh, type FireballSpawn } from './FireballMesh';
import { HeatHaze } from './HeatHaze';
import { WhiteOut } from './WhiteOut';
import { BLAST_STYLES, type BlastHandle, type BlastOpts, type BlastStyle, type BlastTier } from './types';
import { len2 } from '../../npc/nogc';
import { onStructure } from '../water/standing';
import '../water/types';

/**
 * F01 · Cinematic explosion kit (`ctx.fx.blast`), owned by Fx. One call = a layered, film-grade explosion:
 *  0     flash light spike (pooled lights) + white core + star, ground bounce glow (additive ground quad, no light)
 *  0.02  shader fireball (FireballMesh) boiling white → orange → red → soot, tearing open on the smoke under it
 *  0–1.6 the particle kit (spawnExplosion: shock dome, dust ring, puffs −35 % under the shader fireball, sparks,
 *        chips, embers, burning streamers), hot physical chunks (D01 debris), crater fires, a smoke column
 *  d/343 the camera shake + FOV kick arrive with the boom (Audio delays the boom the same way)
 * Huge blasts add satellites + cook-offs + base-surge rings, nukes a mushroom of shader stages and a white-out.
 * Heat haze (HeatHaze: one screen distortion pass, Medium+), the boom's chromatic punch, F02's shock ring when present,
 * and the wave shattering the player car's glass (huge ≤ 250 m, nuke ≤ 1.5 km). Contract with D01: see ./types.ts.
 * Floating origin: fireballs/particles live in the fx root (core shifts it); queued cook-offs and heat sources shift
 * on originShift.
 */

/** What the kit needs from Fx (Fx implements it). */
export interface BlastHost extends FxKit, StreamerSink {
  /** GPU particle path usable (else the fallback blast mesh). */
  readonly fxOk: boolean;
  /** Crash replay running (no cook-offs / shakes / new damage). */
  readonly replaying: boolean;
  blastSurface(p: THREE.Vector3, R: number, out: SurfaceOut): void;
  blastParticles(o: ExplosionOpts, dust: number[]): void;
  /** Record a fresh blast so the generic 'explosion' handler does not draw a second fireball. */
  markRecent(x: number, z: number, r: number): void;
  /** Fallback mesh fireball (particle path failed). */
  fallbackBlast(p: THREE.Vector3, R: number): void;
  fuelFire(o: { position: THREE.Vector3; velocity?: THREE.Vector3; size: number; duration: number; onWater: boolean }): void;
}

export interface SurfaceOut {
  surface: 'ground' | 'water' | null;
  y: number;
  dust: number[];
  /** FR-0026: the blast hit a structure that stands over water. */
  over?: boolean;
}

/** Style name → shader / tint id. */
const STYLE_ID: Record<BlastStyle, number> = { default: 0, neon: 1, candy: 2, voxel: 3, ash: 4, crystal: 5, storm: 6 };
/** Flash colour per style. */
const STYLE_LIGHT: Record<BlastStyle, [number, number, number]> = {
  default: [1, 0.82, 0.6], neon: [1, 0.3, 0.95], candy: [1, 0.75, 0.88], voxel: [1, 0.8, 0.55],
  ash: [1, 0.62, 0.4], crystal: [0.8, 0.9, 1], storm: [0.85, 0.82, 1],
};
/** Hot chunks look per style (ground blasts; air blasts throw metal). */
const STYLE_CHUNK: Record<BlastStyle, DebrisLook> = {
  default: 'dirt', neon: 'neon', candy: 'candy', voxel: 'voxel', ash: 'ash', crystal: 'crystal', storm: 'dirt',
};

interface Cookoff {
  active: boolean;
  due: number;
  /** fx clock when queued (T2-N05 rewind: dropAfter). */
  born: number;
  x: number;
  y: number;
  z: number;
  style: BlastStyle;
}

interface QueuedShake {
  active: boolean;
  due: number;
  trauma: number;
  time: number;
  fov: number;
  /** Real clock of the blast (→ lastShakeLate). */
  born: number;
}

/** The pressure wave on its way to the player car (glass, later V05 tyres). */
interface QueuedWave {
  active: boolean;
  due: number;
  strength: number;
}

type EnvFlash = { addFlash?(peak: number, decayS?: number, color?: THREE.ColorRepresentation): void };
type BiomeStyle = { biomeDefAt?(x: number, z: number): { explosionStyle?: string } | null | undefined };

const MAX_DEPTH = 4;
const DEAD: BlastHandle = { id: 0, tier: 'small', radius: 0, fireball: 0, style: 'default', reached: 0 };
const _cam = new THREE.Vector3();
const _dir = new THREE.Vector3();
const _fire = new THREE.Vector3();
const _chunk = new THREE.Vector3();
const _cook = new THREE.Vector3();
const _plume = new THREE.Vector3();
const _g = new THREE.Vector3();
const _w = new THREE.Vector3();
const _wv = new THREE.Vector3();

export class BlastKit {
  /** Shader fireballs (null when the particle path failed or their program did not link on this GPU). */
  fireballs: FireballMesh | null;
  /** Session style forced by `blast style …` (null = auto: the biome's, else default). */
  forcedStyle: BlastStyle | null = null;
  /** Stats for gca.json().features.blast. */
  readonly last = { tier: '' as BlastTier | '', x: 0, z: 0, t: -1, radius: 0, fireball: 0, style: 'default' as BlastStyle, source: '' };
  total = 0;
  lastShakeAt = -1;
  /** Seconds between the last landed shake's blast and its arrival (≈ d / 343). */
  lastShakeLate = -1;
  /** Heat haze sources + the distortion pass routing. */
  readonly haze: HeatHaze;
  /** Full-screen white-out (nuke) / exposure pop (huge up close). */
  readonly whiteout: WhiteOut;

  private seq = 0;
  private depth = 0;
  private realClock = 0;
  /** Death times (fx clock) of recent blasts → live count. */
  private lives = new Float64Array(32).fill(-1);
  private livesHead = 0;
  private cookoffs: Cookoff[] = [];
  private shakes: QueuedShake[] = [];
  private waves: QueuedWave[] = [];
  private readonly surf: SurfaceOut = { surface: 'ground', y: 0, dust: [0.8, 0.76, 0.7] };
  private readonly ex: ExplosionOpts = {
    x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0, radius: 1, kind: 'car', surface: null, surfaceY: 0, light: false,
  };
  private readonly fb: FireballSpawn = {
    x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0, R: 1, T: 1, style: 0, rise: 1, squash: 1, lifeK: 1, heat: 1, delay: 0, riseDelay: 0,
  };
  /** D01 inputs / event payloads, one per nesting level (a damage callback may blast again). */
  private inputs: DamageInput[] = [];
  private evPos: THREE.Vector3[] = [];

  constructor(
    private readonly ctx: GameContext,
    private readonly host: BlastHost,
    fireballs: FireballMesh | null,
  ) {
    this.fireballs = fireballs;
    for (let i = 0; i < MAX_DEPTH; i++) {
      this.inputs.push({ position: new THREE.Vector3(), radius: 1, impulse: 0, kind: 'explosion' });
      this.evPos.push(new THREE.Vector3());
    }
    for (let i = 0; i < 24; i++) this.cookoffs.push({ active: false, due: 0, born: 0, x: 0, y: 0, z: 0, style: 'default' });
    for (let i = 0; i < 16; i++) this.shakes.push({ active: false, due: 0, trauma: 0, time: 0, fov: 0, born: 0 });
    for (let i = 0; i < 4; i++) this.waves.push({ active: false, due: 0, strength: 0 });
    this.haze = new HeatHaze(ctx);
    this.whiteout = new WhiteOut();
    this.onQuality();
  }

  /** Behind the loading bar: the white-out quad draws (transparent) a few frames, the Medium heat pass compiles. */
  warmup(): void {
    this.whiteout.warmup(4);
    this.haze.warm();
  }

  /** The fireball program failed on this device: drop the layer (the particle puffs come back at full count). */
  disableFireballs(): void {
    if (!this.fireballs) return;
    this.fireballs.dispose();
    this.fireballs = null;
  }

  onQuality(): void {
    if (this.fireballs) this.fireballs.cap = BLAST.maxFireballs[this.ctx.quality.level] ?? 8;
  }

  /** Blasts whose main layers are still running. */
  get live(): number {
    const now = this.host.time;
    let n = 0;
    for (let i = 0; i < this.lives.length; i++) if (this.lives[i] > now) n++;
    return n;
  }

  get queued(): number {
    let n = 0;
    for (const c of this.cookoffs) if (c.active) n++;
    for (const s of this.shakes) if (s.active) n++;
    return n;
  }

  get fireballsLive(): number {
    return this.fireballs?.live(this.host.time) ?? 0;
  }

  get pendingShakes(): number {
    let n = 0;
    for (const s of this.shakes) if (s.active) n++;
    return n;
  }

  /** Seconds until the next queued shake lands (-1 = none on its way). */
  get nextShakeIn(): number {
    let t = Infinity;
    for (const s of this.shakes) if (s.active) t = Math.min(t, s.due - this.realClock);
    return t === Infinity ? -1 : Math.max(0, t);
  }

  get clock(): number {
    return this.realClock;
  }

  // ─────────────────────────────── resolve ───────────────────────────────
  tierFromRadius(radius: number): BlastTier {
    const t = BLAST.tierRadius;
    return radius < t.medium ? 'small' : radius < t.huge ? 'medium' : radius < t.nuke ? 'huge' : 'nuke';
  }

  private tierFromFireball(R: number): BlastTier {
    const T = BLAST.tiers;
    return R < (T.small.rMax + T.medium.rMin) / 2 ? 'small' : R < (T.medium.rMax + T.huge.rMin) / 2 ? 'medium' : R < (T.huge.rMax + T.nuke.rMin) / 2 ? 'huge' : 'nuke';
  }

  resolveStyle(s: BlastOpts['style'], x: number, z: number): BlastStyle {
    if (s && s !== 'auto' && BLAST_STYLES.includes(s)) return s;
    if (this.forcedStyle) return this.forcedStyle;
    try {
      const def = (this.ctx.terrain as unknown as BiomeStyle | undefined)?.biomeDefAt?.(x, z);
      const st = def?.explosionStyle as BlastStyle | undefined;
      if (st && BLAST_STYLES.includes(st)) return st;
    } catch {
      /* terrain not ready */
    }
    return 'default';
  }

  // ─────────────────────────────── blast ───────────────────────────────
  blast(o: BlastOpts): BlastHandle {
    const p = o?.position;
    if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y) || !Number.isFinite(p.z)) return DEAD;
    if (this.depth >= MAX_DEPTH) return DEAD;
    const depth = this.depth++;
    try {
      return this.blastAt(o, p, depth);
    } finally {
      this.depth--;
    }
  }

  private blastAt(o: BlastOpts, p: THREE.Vector3, depth: number): BlastHandle {
    const cfg = BLAST;
    const host = this.host;
    let radius = o.radius !== undefined && o.radius > 0 && Number.isFinite(o.radius) ? o.radius : undefined;
    let R = o.fireball !== undefined && o.fireball > 0 && Number.isFinite(o.fireball) ? o.fireball : undefined;
    const tier: BlastTier = o.tier && cfg.tiers[o.tier] ? o.tier : radius !== undefined ? this.tierFromRadius(radius) : R !== undefined ? this.tierFromFireball(R) : 'medium';
    const tc = cfg.tiers[tier];
    const gy = host.ground(p.x, p.z);
    const agl = p.y - gy;
    if (R === undefined) R = radius !== undefined ? Math.min(tc.rMax * 1.6, Math.max(tc.rMin * 0.6, radius / tc.dmgK)) : tc.rDefault;
    if (radius === undefined) radius = tier === 'nuke' ? (agl > cfg.groundMax * R ? cfg.nukeAirRadius : cfg.nukeGroundRadius) : R * tc.dmgK;
    // T2 hook (G09): the explosion-power slider grows the fireball × p^⅓ (D01 scales the damage itself; X01 passes its own scaled fireball)
    const g9 = this.ctx.physicsSliders?.values.explosion;
    if (o.fireball === undefined && g9 !== undefined && g9 > 0 && g9 !== 1) R *= Math.cbrt(g9);
    const T =Math.min(3, Math.max(0.7, Math.pow(R / 6, 0.3)));
    const style = this.resolveStyle(o.style, p.x, p.z);
    const id = ++this.seq;
    const impulse = o.impulse !== undefined && Number.isFinite(o.impulse) ? Math.max(0, o.impulse) : tc.impulse;
    const source = o.source ?? 'blast';
    const replay = host.replaying;
    // T2 hook (T2-N08): a blast centred inside a stasis dome does not happen yet: the dome holds it as a fireball
    if (!replay && this.ctx.features.stasis?.swallow(p, radius, impulse, R, source)) return DEAD;

    // T7 hook (FR-0026): roof or water? Ask before the damage takes the roof away (the answer is kept for this frame)
    onStructure(this.ctx, p);

    // ── 1. damage first (D01): its dedupe ring then skips the legacy event below ──
    let reached = 0;
    const dmg = this.ctx.damage;
    if (o.damage !== false && dmg && !replay) {
      const inp = this.inputs[depth];
      inp.position.copy(p);
      inp.radius = radius;
      inp.impulse = impulse;
      inp.kind = 'explosion';
      inp.source = source;
      inp.sourceRef = o.sourceRef;
      inp.damage = o.dp;
      inp.collider = o.collider;
      inp.dir = o.dir;
      inp.normal = o.normal;
      inp.velocity = o.velocity;
      inp.legacyEvent = false;
      try {
        reached = dmg.apply(inp);
      } catch (err) {
        reportError('[blast] damage.apply threw', err);
      }
      inp.sourceRef = undefined;
      inp.dir = inp.normal = inp.velocity = undefined;
    }

    // ── 2. the look ──
    const live = this.live;
    try {
      this.visual(o, p, R, T, tier, tc, style, live);
    } catch (err) {
      reportError('[blast] visuals failed', err);
    }
    this.lives[this.livesHead] = host.time + 2.4 * T + 1;
    this.livesHead = (this.livesHead + 1) % this.lives.length;

    // ── 3a. F02: the ground ring + air shell (tier ≥ medium by default). Spawned BEFORE the events: the NPCs' knock
    // timing (C04) reads its front speed; `inner` = our own damage reach (the wave pushes / damages beyond it only) ──
    if (!replay && (o.shock ?? tier !== 'small')) {
      try {
        this.ctx.features.shockwave?.spawn({ position: p, tier, source, inner: o.legacy !== false ? radius : 0, airOnly: agl > cfg.groundMax * R });
      } catch (err) {
        reportError('[blast] shockwave.spawn threw', err);
      }
    }

    // ── 3. events: 'blast' first (camera + audio take it, then skip the legacy one), then the legacy 'explosion' ──
    const ev = this.ctx.events;
    const pos = this.evPos[depth].copy(p);
    const sound = o.sound !== false;
    const camera = o.camera !== false;
    ev.emit('blast', { position: pos, tier, radius, fireball: R, style, source, sound, camera, id });
    if (o.legacy !== false) {
      host.markRecent(p.x, p.z, R);
      pos.copy(p);
      ev.emit('explosion', { position: pos, radius, force: Math.min(4, Math.max(0.2, impulse / 13)) });
    }

    // ── 4. the world: trees flatten, cook-offs, the shake on arrival, the night sky ──
    if (!replay) {
      if (o.legacy !== false && tier !== 'small' && agl < cfg.groundMax * R && radius >= 6) {
        try {
          this.ctx.terrain?.blastTrees?.(_g.set(p.x, gy, p.z), radius * cfg.trees);
        } catch (err) {
          reportError('[blast] blastTrees threw', err);
        }
      }
      // T6 hook (FR-0033): `cookoffs: false` = no small blasts after this one (the pile-up finale stays the last)
      if (o.cookoffs !== false && tc.cookoffs[1] > 0 && agl < cfg.groundMax * R) this.queueCookoffs(p, R, tc, style);
      if (camera) this.queueShake(p, tc);
      if ((tier === 'huge' || tier === 'nuke') && GLOBAL_UNIFORMS.uNight.value > 0.3) {
        const env = this.ctx.env as unknown as EnvFlash;
        const peak = tier === 'nuke' ? cfg.skyFlash.nuke : cfg.skyFlash.huge;
        env.addFlash?.(peak, cfg.skyFlash.decay, style === 'neon' ? 0xff40e0 : 0xffa050);
      }
      if (camera) this.flashOut(p, tier, style);
      if (o.legacy !== false) this.queueWave(p, tier);
    }

    this.total++;
    const L = this.last;
    L.tier = tier;
    L.x = p.x + this.ctx.origin.offset.x;
    L.z = p.z + this.ctx.origin.offset.z;
    L.t = this.realClock;
    L.radius = radius;
    L.fireball = R;
    L.style = style;
    L.source = source;
    return { id, tier, radius, fireball: R, style, reached };
  }

  // ─────────────────────────────── layers ───────────────────────────────
  private visual(o: BlastOpts, p: THREE.Vector3, R: number, T: number, tier: BlastTier, tc: BlastTierCfg, style: BlastStyle, live: number): void {
    const cfg = BLAST;
    const host = this.host;
    const sid = STYLE_ID[style];
    if (!host.fxOk) {
      host.fallbackBlast(p, R);
      const X = CONFIG.fx.explosion;
      const peak = tc.light * (tc.lightRef > 0 ? (R / tc.lightRef) ** 2 : 1);
      host.flash(p.x, p.y + R * 0.3, p.z, peak, tc.decay, X.flashDistance * R);
      return;
    }
    const surf = this.surf;
    host.blastSurface(p, R, surf);
    const near = surf.surface !== null;
    const onGround = surf.surface === 'ground';
    const crowded = live > cfg.maxLive && tier === 'small';
    const vel = o.velocity;
    const vx = vel ? vel.x : 0, vy = vel ? vel.y : 0, vz = vel ? vel.z : 0;
    const fireballs = this.fireballs;
    const shader = !!fireballs && tc.core > 0 && !crowded;
    const now = host.time;

    // the particle kit (flash light below, with the tier's numbers)
    const ex = this.ex;
    ex.x = p.x;
    ex.y = p.y;
    ex.z = p.z;
    ex.vx = vx;
    ex.vy = vy;
    ex.vz = vz;
    ex.radius = R;
    ex.kind = tier === 'small' ? 'secondary' : tier === 'medium' ? 'car' : 'plane';
    ex.surface = surf.surface;
    ex.surfaceY = surf.y;
    ex.light = false;
    ex.fireK = shader ? cfg.puffCut : 1;
    ex.streamers = crowded ? 0 : tc.streamers;
    const neon = style === 'neon'; // pure light: no soot column, no sooty crater fires
    ex.column = onGround && !neon && len2(vx, vz) < 8 && !this.inTunnel(p) ? tc.column : 0;
    ex.columnScale = tier === 'nuke' ? 0.5 : 1;
    ex.style = sid;
    // T8-N05: in paint mode the dust / puffs take the blast's paint colour (the far plume too, see farPlume)
    const paintC = host.replaying ? -1 : paintBlastColor(p.x, p.z);
    host.blastParticles(ex, paintDust(paintC, surf.dust));

    // light spike (pooled point lights; never created here)
    const lc = STYLE_LIGHT[style];
    const peak = tc.light * (tc.lightRef > 0 ? (R / tc.lightRef) ** 2 : 1);
    host.flash(p.x, p.y + 0.3 * R, p.z, peak, tc.decay, CONFIG.fx.explosion.flashDistance * R, 0, lc[0], lc[1], lc[2]);

    // shader fireball(s)
    if (shader && fireballs) {
      const fb = this.fb;
      const inh = cfg.inherit;
      const set = (x: number, y: number, z: number, r: number, delay: number, rise: number, squash: number, lifeK: number, heat: number, riseDelay: number) => {
        fb.x = x;
        fb.y = y;
        fb.z = z;
        fb.vx = vx * inh;
        fb.vy = vy * inh;
        fb.vz = vz * inh;
        fb.R = r;
        fb.T = T;
        fb.style = sid;
        fb.rise = rise;
        fb.squash = squash;
        fb.lifeK = lifeK;
        fb.heat = heat;
        fb.delay = delay;
        fb.riseDelay = riseDelay;
        fireballs.spawn(fb, now, true);
      };
      // the core, born a beat after the flash
      set(p.x, p.y, p.z, R, 0.02 * T, tier === 'nuke' ? 2.6 : 1, 1, tier === 'nuke' ? 3 : 1, 1, 0);
      for (let i = 0; i < tc.satellites; i++) {
        const a = rnd(0, Math.PI * 2);
        const d = rnd(0.55, 0.85) * R;
        set(p.x + Math.cos(a) * d, p.y + rnd(0.1, 0.45) * R, p.z + Math.sin(a) * d, R * rnd(0.4, 0.55), rnd(0.08, 0.22) * T, 1.3, 1, 0.85, 0.9, 0.1);
      }
      // the nuke: a stem of rising stages, then a wide flattened cap rolling over the top
      for (let i = 0; i < tc.stages; i++) {
        const cap = i >= tc.stages - 3;
        const k = i / Math.max(1, tc.stages - 1);
        const r = cap ? R * (0.85 + 0.2 * (i - (tc.stages - 3))) : R * (0.42 + 0.06 * i);
        set(p.x + rnd(-0.08, 0.08) * R, p.y + (0.35 + 0.5 * k) * R, p.z + rnd(-0.08, 0.08) * R, r, (0.12 + 0.35 * k) * T, cap ? 3.2 : 2.2 + k, cap ? 0.55 : 1, cap ? 4 : 2.6, cap ? 0.9 : 0.8, cap ? 0.5 : 0.2);
      }
    }

    // heat haze: the air over the fireball shimmers (one screen pass; Medium+ only)
    if (tc.haze > 0 && !crowded) {
      const hz = cfg.haze;
      const life = this.ctx.quality.isMobile ? Math.min(hz.mobileMax, tc.haze) : tc.haze;
      this.haze.add(p.x, p.y + 0.3 * R, p.z, R * hz.radius, now + 0.05 * T, life, neon ? 0.7 : 1, (hz.rise * 0.35 * R) / T);
    }

    // huge / nuke: base-surge rings and a low dust skirt rolling out along the ground
    if (onGround && (tier === 'huge' || tier === 'nuke')) this.baseSurge(p, R, T, surf, tier === 'nuke');
    // on water: a tall column of spray instead of the dust
    if (surf.surface === 'water' && tier !== 'small') {
      const h = Math.min(90, R * 2.5);
      _w.set(p.x, surf.y, p.z);
      _wv.set(vx * 0.3, -Math.sqrt(70 * h), vz * 0.3);
      // F09: a classified impact (a nuke = cataclysm: column, dome, rings; the fireball boils the water: steam)
      if (this.ctx.fx.waterImpact) this.ctx.fx.waterImpact({ position: _w, velocity: _wv, size: Math.min(60, R * 0.7), cls: tier === 'nuke' ? 'cataclysm' : undefined, hot: true, waterY: surf.y, source: `blast ${tier}` });
      else this.ctx.fx.splash?.({ position: _w, velocity: _wv, size: Math.min(60, R * 0.7) });
    } else if (surf.surface === 'water' && !crowded) {
      // T7 hook (FR-0013): a small warhead in the water splashes and sends out a ring too
      _w.set(p.x, surf.y, p.z);
      _wv.set(vx * 0.2, -Math.sqrt(70 * Math.max(4, R * 2)), vz * 0.2);
      this.ctx.fx.waterImpact?.({ position: _w, velocity: _wv, size: Math.max(1, R * 0.7), cls: 'splash', waterY: surf.y, source: `blast ${tier}` });
    }

    // ground bounce glow: an additive quad on the ground lights it without a real light
    if (onGround) {
      const s = host.s;
      s.reset();
      s.x = p.x;
      s.y = surf.y + 0.25;
      s.z = p.z;
      s.floor = surf.y + 0.15;
      s.stretch = -1;
      s.cell = CELL.GLOW;
      s.ramp = RAMP.FLASH;
      s.size0 = tc.glow * R * 0.7;
      s.size1 = tc.glow * R;
      s.life = tc.glowLife * T;
      s.heat = 2.5;
      s.rot = rnd(0, 6.28);
      s.tint(lc[0], lc[1] * 0.92, lc[2] * 0.8, 0.9);
      host.glow.emit(s, now);
    }

    // lingering fires in the crater (burning slicks on water)
    let firesLit = false;
    if (o.fires !== false && near && !neon && tc.fires > 0 && Math.random() < tc.fireChance) {
      firesLit = true;
      const n = tc.fires;
      for (let i = 0; i < n; i++) {
        const ring = tier === 'nuke';
        const a = ring ? (i / n) * Math.PI * 2 + rnd(-0.15, 0.15) : rnd(0, Math.PI * 2);
        const d = ring ? R * rnd(0.85, 1.05) : R * rnd(0.1, 0.8);
        _fire.set(p.x + Math.cos(a) * d, surf.y, p.z + Math.sin(a) * d);
        host.fuelFire({ position: _fire, size: tc.fireSize * rnd(0.75, 1.2), duration: tc.fireLife * rnd(0.8, 1.15), onWater: surf.surface === 'water' });
      }
    }

    // F10: the column that marks the horizon for minutes (huge / nuke always, medium when its fires stayed)
    if (!host.replaying && !neon) this.farPlume(p, R, tier, surf, firesLit, onGround);

    // hot physical chunks (D01's pooled debris: real bodies that glow molten, then settle into rubble)
    const debris = this.ctx.damage?.debris;
    if (o.chunks !== false && debris && tc.chunks > 0 && !this.host.replaying) {
      const air = !near;
      _chunk.set(p.x, air ? p.y : Math.max(p.y, surf.y + 0.6), p.z);
      try {
        debris.burst(_chunk, {
          count: air ? Math.ceil(tc.chunks * 0.5) : tc.chunks,
          size: tc.chunkSize * rnd(0.85, 1.15),
          look: air && !surf.over ? 'metal' : surf.surface === 'water' ? 'ash' : STYLE_CHUNK[style],
          velocity: vel,
          speed: Math.min(45, 8 + R * 0.6),
          hot: 0.85,
        });
      } catch (err) {
        reportError('[blast] debris burst failed', err);
      }
    }
  }

  /**
   * F10 · far plume for a blast: nuke → a mushroom over the ground under it (air bursts too), huge on the ground → a
   * smoke column 400–800 m (steam on water), medium → a 150 m column only when its crater fires stayed. Height ∝ E^¼
   * (E ∝ R³ → R^¾).
   */
  private farPlume(p: THREE.Vector3, R: number, tier: BlastTier, surf: SurfaceOut, firesLit: boolean, onGround: boolean): void {
    const fx = this.ctx.fx;
    if (!fx.plume) return;
    const water = surf.surface === 'water';
    const T = BLAST.tiers;
    // T8-N05: paint mode tints the column (a nuke's mushroom goes rainbow)
    const pc = paintColorNear(p.x, p.z);
    const tint: number | 'rainbow' | undefined = pc < 0 ? undefined : tier === 'nuke' ? 'rainbow' : pc;
    if (tier === 'nuke') {
      const k = Math.pow(R / T.nuke.rDefault, 0.75);
      _plume.set(p.x, surf.surface !== null ? surf.y : this.host.ground(p.x, p.z), p.z);
      fx.plume({ position: _plume, kind: 'mushroom', height: Math.min(4000, Math.max(2500, 3000 * k)), width: 2000, life: 360, glow: 1, source: 'blast.nuke', tint });
      if (water) fx.plume({ position: _plume, kind: 'steam', height: 800, width: 500, life: 200, source: 'blast.nuke' });
      return;
    }
    if (surf.surface === null) return; // air bursts leave no column
    _plume.set(p.x, surf.y, p.z);
    if (tier === 'huge') {
      const k = Math.max(0, Math.min(1, (R - T.huge.rMin) / Math.max(1, T.huge.rMax - T.huge.rMin)));
      if (water) fx.plume({ position: _plume, kind: 'steam', height: 300 + 400 * k, width: 260, life: 180, source: 'blast.huge' });
      else fx.plume({ position: _plume, kind: 'smoke', height: 400 + 400 * k, width: 250 + 350 * k, life: 480, glow: 0.9, source: 'blast.huge', tint });
    } else if (tier === 'medium' && firesLit && onGround) {
      const h = 150 * Math.pow(R / T.medium.rDefault, 0.75);
      fx.plume({ position: _plume, kind: 'smoke', height: Math.max(110, Math.min(260, h)), width: Math.max(80, Math.min(140, h * 0.6)), life: 240, glow: 0.55, source: 'blast.medium', tint });
    }
  }

  /** Two base-surge dust rings (0.3 T, 0.8 T) and a skirt of low billows rolling outward (0.15 T). */
  private baseSurge(p: THREE.Vector3, R: number, T: number, surf: SurfaceOut, nuke: boolean): void {
    const host = this.host;
    const s = host.s;
    const now = host.time;
    const sg = BLAST.surge;
    const dc = surf.dust;
    for (let i = 0; i < 2; i++) {
      s.reset();
      s.x = p.x;
      s.y = surf.y + 0.4;
      s.z = p.z;
      s.floor = surf.y + 0.3;
      s.stretch = -1;
      s.cell = CELL.RING;
      s.ramp = RAMP.RING_DUST;
      s.size0 = R * (1.4 + i);
      s.size1 = R * sg.size[i];
      s.life = sg.life * T * (1 + 0.5 * i);
      s.delay = sg.delays[i] * T;
      s.rot = rnd(0, 6.28);
      s.tint(dc[0], dc[1], dc[2], 0.8 - 0.2 * i);
      host.main.emit(s, now);
    }
    const n = count(nuke ? 30 : 18, host.q, 48);
    const w = host.wind;
    for (let i = 0; i < n; i++) {
      const a = (i / Math.max(1, n)) * Math.PI * 2 + rnd(-0.12, 0.12);
      const ca = Math.cos(a);
      const sa = Math.sin(a);
      const sp = rnd(0.9, 1.4) * R / T;
      s.reset();
      s.x = p.x + ca * 0.8 * R;
      s.y = surf.y + rnd(0.05, 0.15) * R;
      s.z = p.z + sa * 0.8 * R;
      s.vx = ca * sp;
      s.vy = rnd(0.02, 0.1) * R / T;
      s.vz = sa * sp;
      s.air(0.9 / T, w, -0.02 * R);
      s.floor = surf.y;
      s.size0 = rnd(0.35, 0.5) * R;
      s.size1 = rnd(0.9, 1.3) * R;
      s.life = rnd(3, 4.5) * T;
      s.delay = 0.15 * T + rnd(0, 0.06) * T;
      s.rot = rnd(0, 6.28);
      s.spin = rnd(-0.2, 0.2);
      s.turb = 0.05 * R;
      s.cell = i & 1 ? CELL.DUST : CELL.SMOKE_B;
      s.ramp = RAMP.DUST;
      const v = rnd(0.85, 1.05);
      s.tint(dc[0] * v, dc[1] * v, dc[2] * v, 0.85);
      host.main.emit(s, now);
    }
  }

  /** Nuke white-out / huge exposure pop, by distance and by how squarely the camera looks at it. */
  private flashOut(p: THREE.Vector3, tier: BlastTier, style: BlastStyle): void {
    if (tier !== 'nuke' && tier !== 'huge') return;
    const W = BLAST.whiteout;
    const cam = this.ctx.engine.camera;
    cam.getWorldPosition(_cam);
    const d = _cam.distanceTo(p);
    const nuke = tier === 'nuke';
    const range = nuke ? W.nukeRange : W.hugeRange;
    if (!(d < range)) return;
    cam.getWorldDirection(_dir);
    const facing = d > 1 ? (_dir.x * (p.x - _cam.x) + _dir.y * (p.y - _cam.y) + _dir.z * (p.z - _cam.z)) / d : 1;
    const sm = (a: number, b: number, x: number) => {
      const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
      return t * t * (3 - 2 * t);
    };
    const view = nuke ? 0.45 + 0.55 * sm(-0.2, 0.7, facing) : sm(0.15, 0.8, facing);
    const fall = nuke ? 1 - 0.65 * sm(W.nukeFull, range, d) : 1 - d / range;
    const amount = (nuke ? W.nuke : W.huge) * view * fall;
    const lc = STYLE_LIGHT[style];
    if (nuke) this.whiteout.trigger(amount, W.nukeRise, W.nukeHold, W.nukeFall, lc[0], 0.5 + 0.5 * lc[1], 0.5 + 0.5 * lc[2]);
    else this.whiteout.trigger(amount, W.hugeRise, W.hugeHold, W.hugeFall, 1, 0.6 + 0.4 * lc[1], 0.4 + 0.6 * lc[2]);
  }

  /** The pressure wave reaches the player car d / 343 s later: its glass bursts (huge ≤ 250 m, nuke ≤ 1.5 km). */
  private queueWave(p: THREE.Vector3, tier: BlastTier): void {
    const range = tier === 'huge' ? BLAST.glassRange : tier === 'nuke' ? BLAST.nukeGlassRange : 0;
    if (!(range > 0)) return;
    const v = this.ctx.vehicle;
    if (!v?.active || v.state.exploded || typeof v.blastWave !== 'function') return;
    const d = v.state.position.distanceTo(p);
    if (!(d < range)) return;
    const strength = 0.85 + 0.15 * (1 - d / range);
    let slot = this.waves.find((w) => !w.active);
    if (!slot) {
      slot = this.waves[0];
      for (const w of this.waves) if (w.strength < slot.strength) slot = w;
    }
    slot.active = true;
    slot.due = this.realClock + d / Math.max(1, BLAST.speedOfSound);
    slot.strength = strength;
  }

  private inTunnel(p: THREE.Vector3): boolean {
    try {
      return !!this.ctx.highways?.inTunnel?.(p);
    } catch {
      return false;
    }
  }

  /**
   * Legacy explosions (the player car's `explosion` event, explosionEx from planes / missiles) get the shader
   * fireball too, so every explosion in the game shares the new look. No damage, no events, no shake (their
   * owners already did those).
   */
  decorate(p: THREE.Vector3, vel: THREE.Vector3, R: number): void {
    const fireballs = this.fireballs;
    if (!fireballs || !this.host.fxOk || !(R >= 3) || this.live > BLAST.maxLive) return;
    const T = Math.min(3, Math.max(0.7, Math.pow(R / 6, 0.3)));
    const fb = this.fb;
    const inh = BLAST.inherit;
    fb.x = p.x;
    fb.y = p.y;
    fb.z = p.z;
    fb.vx = vel.x * inh;
    fb.vy = vel.y * inh;
    fb.vz = vel.z * inh;
    fb.R = R * 0.92;
    fb.T = T;
    fb.style = STYLE_ID[this.resolveStyle('auto', p.x, p.z)];
    fb.rise = 1;
    fb.squash = 1;
    fb.lifeK = 1;
    fb.heat = 1;
    fb.delay = 0.02 * T;
    fb.riseDelay = 0;
    fireballs.spawn(fb, this.host.time, true);
    // the air over it shimmers too (car / plane explosions)
    const hz = BLAST.haze;
    const life = Math.min(this.ctx.quality.isMobile ? hz.mobileMax : 99, R < 5 ? 1.2 : R < 20 ? 2.5 : 4);
    this.haze.add(p.x, p.y + 0.3 * R, p.z, R * hz.radius, this.host.time + 0.05 * T, life, 1, (hz.rise * 0.35 * R) / T);
    this.lives[this.livesHead] = this.host.time + 2.4 * T + 1;
    this.livesHead = (this.livesHead + 1) % this.lives.length;
    // F02: your car / a plane blowing up sends a ring out too (its legacy event already pushed / damaged ~2.3 R)
    if (R >= 4.5 && !this.host.replaying) {
      try {
        const gy = this.host.ground(p.x, p.z);
        this.ctx.features.shockwave?.spawn({
          position: p, tier: R >= 20 ? 'huge' : 'medium', source: 'legacy', inner: 2.3 * R, airOnly: p.y - gy > BLAST.groundMax * R, damage: false,
        });
      } catch (err) {
        reportError('[blast] shockwave.spawn threw', err);
      }
    }
  }

  // ─────────────────────────────── queues ───────────────────────────────
  private queueCookoffs(p: THREE.Vector3, R: number, tc: BlastTierCfg, style: BlastStyle): void {
    const [a, b] = tc.cookoffs;
    const n = Math.round(rnd(a, b + 0.99) - 0.49);
    const [d0, d1] = BLAST.cookoffDelay;
    for (let i = 0; i < n; i++) {
      const c = this.cookoffs.find((x) => !x.active);
      if (!c) return;
      const ang = rnd(0, Math.PI * 2);
      const d = rnd(0.3, 1) * BLAST.cookoffSpread * R;
      c.active = true;
      c.born = this.host.time;
      c.due = this.host.time + rnd(d0, d1);
      c.x = p.x + Math.cos(ang) * d;
      c.z = p.z + Math.sin(ang) * d;
      c.y = this.host.ground(c.x, c.z) + rnd(0.5, 2.5);
      c.style = style;
    }
  }

  private queueShake(p: THREE.Vector3, tc: BlastTierCfg): void {
    const cfg = BLAST;
    const cam = _cam.copy(this.ctx.engine.camera.position);
    const d = cam.distanceTo(p);
    if (!(d < tc.range)) return;
    const f = Math.pow(1 - d / tc.range, cfg.shakeFalloff);
    let trauma = tc.trauma * f;
    if (trauma < 0.01) return;
    try {
      if (this.ctx.highways?.inTunnel?.(cam)) trauma = Math.min(1, trauma * 2);
    } catch {
      /* highways not ready */
    }
    const delay = d < cfg.instantShake ? 0 : d / Math.max(1, cfg.speedOfSound);
    let slot = this.shakes.find((s) => !s.active);
    if (!slot) {
      slot = this.shakes[0];
      for (const s of this.shakes) if (s.trauma < slot.trauma) slot = s;
      if (slot.trauma > trauma) return;
    }
    slot.active = true;
    slot.due = this.realClock + delay;
    slot.born = this.realClock;
    slot.trauma = trauma;
    slot.time = tc.shakeTime * (0.6 + 0.4 * f);
    slot.fov = tc.fov * f;
    if (delay === 0) this.runShakes();
  }

  private runShakes(): void {
    const rig = this.ctx.cameraRig;
    for (const s of this.shakes) {
      if (!s.active || s.due > this.realClock) continue;
      s.active = false;
      try {
        if (rig.blastShake) rig.blastShake(s.trauma, s.time, s.fov);
        else rig.shake(s.trauma, s.time);
      } catch (err) {
        reportError('[blast] camera shake failed', err);
      }
      // the wave punches the lens: a short chromatic split through the heat pass (Medium+)
      this.haze.punch(Math.min(1, s.trauma), BLAST.haze.chromaTime);
      this.lastShakeAt = this.realClock;
      this.lastShakeLate = this.realClock - s.born;
    }
  }

  private runWaves(): void {
    for (const w of this.waves) {
      if (!w.active || w.due > this.realClock) continue;
      w.active = false;
      const v = this.ctx.vehicle;
      if (!v?.active || v.state.exploded) continue;
      try {
        v.blastWave?.(w.strength);
      } catch (err) {
        reportError('[blast] vehicle blastWave threw', err);
      }
    }
  }

  // ─────────────────────────────── per frame ───────────────────────────────
  update(): void {
    const host = this.host;
    const realDt = this.ctx.engine.realDt || 0;
    this.fireballs?.update(host.time, this.ctx.engine.camera);
    this.whiteout.update(realDt);
    this.haze.update(host.time, realDt);
    if (host.replaying) return;
    this.realClock += Math.min(0.25, Math.max(0, realDt));
    this.runShakes();
    this.runWaves();
    const now = host.time;
    for (const c of this.cookoffs) {
      if (!c.active || c.due > now) continue;
      c.active = false;
      _cook.set(c.x, c.y, c.z);
      this.blast({ position: _cook, tier: 'small', fireball: rnd(2.2, 3.4), style: c.style, source: 'blast.cookoff' });
    }
  }

  shift(dx: number, dz: number): void {
    for (const c of this.cookoffs) {
      if (!c.active) continue;
      c.x -= dx;
      c.z -= dz;
    }
    this.haze.shift(dx, dz);
  }

  /** T2-N05 rewind branch: cook-offs queued and heat born after fx time t never happened. */
  dropAfter(t: number): void {
    for (const c of this.cookoffs) if (c.active && c.born > t) c.active = false;
    this.haze.dropAfter(t);
  }

  /** Water on the crater (fx.extinguish): pending cook-offs within radius of a LOCAL point are cancelled. */
  douse(center: THREE.Vector3, radius: number): number {
    let n = 0;
    const r2 = radius * radius;
    for (const c of this.cookoffs) {
      if (!c.active) continue;
      const dx = c.x - center.x;
      const dz = c.z - center.z;
      if (dx * dx + dz * dz > r2) continue;
      c.active = false;
      n++;
    }
    return n;
  }

  /** clearAll (reset): fireballs die, pending cook-offs and shakes are dropped. */
  clear(): void {
    this.fireballs?.clear();
    for (const c of this.cookoffs) c.active = false;
    for (const s of this.shakes) s.active = false;
    for (const w of this.waves) w.active = false;
    this.lives.fill(-1);
    this.haze.clear();
    this.whiteout.clear();
  }

  dispose(): void {
    this.clear();
    this.fireballs?.dispose();
    this.haze.dispose();
    this.whiteout.dispose();
  }
}
