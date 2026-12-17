import * as THREE from 'three';
import type { GameContext, HudButtonHandle } from '../../game/contracts';
import type { PlaneSystem } from '../../plane/PlaneSystem';
import type { Weapons } from '../weapons/Weapons';
import { warmMaterials } from '../../core/warm';
import { SCFG } from './config';
import { Flak } from './Flak';
import { Lights } from './Lights';
import { NightFighters } from './NightFighters';
import { RaidSound } from './sound';
import { Sprites } from './Sprites';
import { updateSquash } from './squash';
import { Stream } from './Stream';
import { PLAYER_KEY, TargetList, type RaidTarget } from './targets';
import type { RaidPhase, RaidStartOpts } from './types';

/**
 * T7-N09 · RAID DIRECTOR. Centre = ABSOLUTE point, radius 1.2 km. Phases: sirens 0–20 s (F11's siren towers on four
 * posts, else our synth), defences 20–90 s (lights on one after another, balloons rise, guns load), stream (waves
 * every 40–70 s from three directions), aftermath (end / 15 min: everything goes, fires stay). Emplacements come from
 * CityData buildings (tallest roofs) when the centre is in the start city, else open ground around it. Owns the
 * sprites (1 draw), lights (2), flak (1), stream (1 impostor draw + ≤ 6 real bombers), balloons (Balloons.ts).
 */
const _p = new THREE.Vector3();
const _v = new THREE.Vector3();
const _m = new THREE.Matrix4();

export interface RaidParts {
  balloons?: {
    place(ax: number, az: number, R: number, n: number): void;
    setOn(on: boolean): void;
    update(dt: number, raid: Raid): void;
    shift(dx: number, dz: number): void;
    clear(): void;
    burstNear(x: number, y: number, z: number, r: number): number;
    raiseNow(): void;
    readonly count: number;
    readonly down: number;
    readonly on: boolean;
  };
}

export class Raid {
  readonly sprites: Sprites;
  readonly lights: Lights;
  readonly flak: Flak;
  readonly stream: Stream;
  readonly sound: RaidSound;
  /** N09-b: night fighter pairs (P08 pilots) vs the stream and the player. */
  readonly fighters: NightFighters;
  readonly T = new TargetList(96);
  parts: RaidParts = {};
  /** The flak gun while manned (targets are gathered around it even without a raid). */
  gunAt: { gx: number; gz: number } | null = null;
  active = false;
  phase: RaidPhase = 'off';
  t = 0;
  /** ABSOLUTE centre, its ground y, radius. */
  ax = 0;
  az = 0;
  gy = 0;
  R = SCFG.radius;
  name = 'here';
  opts: RaidStartOpts = {};
  private sirenPosts: number[] = [];
  private sirenOn = false;
  private glare: HTMLDivElement | null = null;
  private glareK = 0;
  private toneT = 0;
  private wasLit = false;
  private chip: HudButtonHandle | null = null;
  private chipText = '';
  private offs: (() => void)[] = [];
  private shrapT = 0;
  private madeNight = false;
  /** Pathfinder marker flares (the surprise): x y z age, LOCAL. Dropped once per wave as it nears the centre. */
  private fl = new Float32Array(24 * 4);
  private nfl = 0;
  private flareWave = 0;
  flaresDropped = 0;

  constructor(private ctx: GameContext) {
    const low = ctx.quality.isMobile || ctx.quality.level === 'low';
    this.sprites = new Sprites(ctx, (low ? SCFG.puffsLow : SCFG.puffs) + 220);
    this.lights = new Lights(ctx, Math.max(SCFG.lights, SCFG.lightsLow) + 1);
    this.flak = new Flak(ctx, SCFG.quad + SCFG.heavy + 2, low ? SCFG.puffsLow : SCFG.puffs);
    this.stream = new Stream(ctx);
    this.sound = new RaidSound(ctx);
    this.fighters = new NightFighters(ctx, this);
    this.flak.onBurst = (x, y, z, heavy) => this.onBurst(x, y, z, heavy);
    this.flak.onFire = (b) => {
      const c = ctx.engine.camera.position;
      this.sound.gun(Math.sqrt((b.x - c.x) ** 2 + (b.y - c.y) ** 2 + (b.z - c.z) ** 2), b.heavy);
    };
    this.lights.onCone = (t, n) => {
      if (t.key === PLAYER_KEY) {
        ctx.events.emit('searchlight.coned', { player: true, lights: n });
        ctx.events.emit('toast', { text: `🔦 CONED · ${n} searchlights on you · the flak is walking in`, ms: 1800 });
        ctx.events.emit('vibrate', { pattern: [40, 40, 40] });
      } else ctx.events.emit('searchlight.coned', { player: false, lights: n });
    };
  }

  init(): void {
    const ctx = this.ctx;
    this.stream.init();
    this.fighters.init();
    const g = document.createElement('div');
    g.className = 'sl-glare';
    document.body.appendChild(g);
    this.glare = g;
    try {
      warmMaterials(ctx, [
        { material: this.lights.beamMat, instanced: true, geometry: this.lights.beams.geometry },
        { material: this.lights.lamps.material as THREE.Material, instanced: true, geometry: this.lights.lamps.geometry },
        { material: this.sprites.material, geometry: this.sprites.mesh.geometry },
        { material: this.flak.mesh.material as THREE.Material, instanced: true, geometry: this.flak.mesh.geometry },
      ]);
    } catch {
      /* best effort */
    }
    const W = ctx.weapons as unknown as Weapons | undefined;
    if (W?.addRenderHook) this.offs.push(W.addRenderHook((t) => this.flak.renderTracers(t)));
    this.offs.push(
      ctx.events.on('originShift', (e) => this.shift(e.delta.x, e.delta.z)),
      ctx.events.on('weaponHit', (e) => {
        if (!this.active || e.kind !== 'explosion') return;
        const n = this.flak.silence(e.position.x, e.position.y, e.position.z, 18);
        if (n) ctx.events.emit('toast', { text: `🔇 Flak battery silenced${n > 1 ? ` ×${n}` : ''}`, ms: 1400 });
        this.parts.balloons?.burstNear(e.position.x, e.position.y, e.position.z, 20);
      }),
      ctx.events.on('physicsBudget.cleanup', () => {
        if (this.active) this.stop();
      }),
    );
    this.chip = ctx.ui.addButton({
      id: 'searchlight.raid', slot: 'chip', label: 'AIR RAID', icon: '🚨', modes: 'all', priority: 6,
      visible: () => this.active, onPress: () => this.onChip?.(),
    });
  }

  onChip: (() => void) | null = null;
  /** The emplacements were rebuilt (a raid started / ended): the flak gun takes a gun again. */
  onRebuilt: (() => void) | null = null;

  private shift(dx: number, dz: number): void {
    this.lights.shift(dx, dz);
    this.flak.shift(dx, dz);
    this.parts.balloons?.shift(dx, dz);
    this.fighters.shift(dx, dz);
    for (let i = 0; i < this.nfl; i++) {
      this.fl[i * 4] -= dx;
      this.fl[i * 4 + 2] -= dz;
    }
    for (let i = 0; i < this.sirenPosts.length; i += 3) {
      this.sirenPosts[i] -= dx;
      this.sirenPosts[i + 2] -= dz;
    }
  }

  // ───────────────────────────── start / stop ─────────────────────────────
  start(ax: number, az: number, o: RaidStartOpts = {}): string {
    const ctx = this.ctx;
    if (this.active) this.stop(true);
    this.ax = ax;
    this.az = az;
    this.opts = o;
    this.name = o.name ?? 'here';
    const off = ctx.origin.offset;
    const lx = ax - off.x, lz = az - off.z;
    try {
      this.gy = Math.max(0, ctx.world.groundHeightAt(lx, lz));
    } catch {
      this.gy = 0;
    }
    if (!Number.isFinite(this.gy)) this.gy = 0;
    this.R = SCFG.radius;
    const low = ctx.quality.isMobile || ctx.quality.level === 'low';
    const nL = low ? SCFG.lightsLow : SCFG.lights;
    const nQ = low ? SCFG.quadLow : SCFG.quad;
    const nH = low ? SCFG.heavyLow : SCFG.heavy;
    const sites = this.pickSites(lx, lz, nL, nQ + nH);
    this.lights.place(sites.lights, lx, lz);
    this.flak.place(sites.guns, nQ);
    this.stream.setCentre(ax, az, this.R, this.gy);
    this.sirenPosts = sites.sirens;
    this.parts.balloons?.place(ax, az, this.R, low ? SCFG.balloonsLow : SCFG.balloons);
    this.active = true;
    this.t = 0;
    this.phase = 'sirens';
    this.flareWave = 0;
    this.nfl = 0;
    this.fighters.resetStats();
    this.madeNight = false;
    if (o.night && (ctx.env.nightFactor ?? 0) < 0.5 && ctx.env.setTime) {
      ctx.env.setTime(23);
      this.madeNight = true;
    }
    this.sirens(true);
    ctx.events.emit('searchlight.phase', { phase: 'sirens', ax, az });
    if (o.quick) this.skipTo('stream');
    this.onRebuilt?.();
    return `🚨 AIR RAID on ${this.name} · sirens now, searchlights + balloons + flak in ${SCFG.sirensS} s, bombers from ${SCFG.defencesS} s · ${nL} lights, ${nQ + nH} guns`;
  }

  /** Jump the phase clock (commands, quick starts). */
  skipTo(p: 'defences' | 'stream'): void {
    if (!this.active) return;
    if (p === 'defences' && this.t < SCFG.sirensS) this.t = SCFG.sirensS;
    if (p === 'stream' && this.t < SCFG.defencesS) {
      this.t = SCFG.defencesS;
      this.enterDefences(true);
    }
  }

  stop(silent = false): string {
    const ctx = this.ctx;
    if (!this.active) return 'no raid running';
    this.active = false;
    this.phase = 'off';
    this.lights.clear();
    this.flak.clear();
    this.flak.on = false;
    this.flak.barrage = null;
    const down = this.stream.down;
    this.stream.clear();
    this.fighters.end(true);
    this.parts.balloons?.clear();
    this.sirens(false);
    ctx.events.emit('searchlight.phase', { phase: 'off', ax: this.ax, az: this.az });
    if (this.opts.night && this.madeNight && SCFG.dawn) ctx.env.setTime?.(6.2);
    this.setGlare(0);
    this.onRebuilt?.();
    if (!silent) ctx.events.emit('toast', { text: `🕊 All clear · ${down} bombers down`, ms: 2400 });
    return `🕊 raid over · ${down} bombers down · fires stay`;
  }

  private sirens(on: boolean): void {
    const ctx = this.ctx;
    const ss = (ctx.audio as unknown as { cineSirens?: { exodusRaid?(p: ArrayLike<number> | null): void } | null }).cineSirens;
    if (ss?.exodusRaid) {
      try {
        ss.exodusRaid(on ? this.sirenPosts : null);
        this.sirenOn = false;
        return;
      } catch {
        /* our synth */
      }
    }
    this.sirenOn = on;
  }

  // ───────────────────────────── sites ─────────────────────────────
  private pickSites(cx: number, cz: number, nL: number, nG: number): { lights: number[]; guns: number[]; sirens: number[] } {
    const ctx = this.ctx;
    const R = this.R;
    const lights: number[] = [], guns: number[] = [], sirens: number[] = [];
    const roofs: { x: number; y: number; z: number; h: number; r: number }[] = [];
    const bl = ctx.world?.data?.buildings ?? [];
    for (const b of bl) {
      const d2 = (b.x - cx) ** 2 + (b.z - cz) ** 2;
      if (d2 > R * R * 1.1) continue;
      roofs.push({ x: b.x, y: b.y + b.h, z: b.z, h: b.h, r: Math.max(b.w, b.d) * 0.5 });
    }
    roofs.sort((a, b) => b.h - a.h);
    const used: number[] = [];
    const far = (x: number, z: number, m: number) => {
      for (let i = 0; i < used.length; i += 2) if ((used[i] - x) ** 2 + (used[i + 1] - z) ** 2 < m * m) return false;
      return true;
    };
    const ground = (out: number[], n: number, rMin: number, rMax: number, sep: number) => {
      let tries = 0;
      while (out.length < n * 3 && tries++ < n * 30) {
        const a = Math.random() * Math.PI * 2, r = rMin + Math.sqrt(Math.random()) * (rMax - rMin);
        const x = cx + Math.cos(a) * r, z = cz + Math.sin(a) * r;
        if (!far(x, z, sep)) continue;
        let inside = false;
        for (const b of roofs) if ((b.x - x) ** 2 + (b.z - z) ** 2 < (b.r + 4) ** 2) inside = true;
        if (inside) continue;
        let y = this.gy;
        try {
          y = ctx.world.groundHeightAt(x, z);
          if (ctx.world.isDeepWater(x, z)) continue;
        } catch {
          /* keep */
        }
        if (!Number.isFinite(y)) continue;
        out.push(x, y, z);
        used.push(x, z);
      }
    };
    // lights: the tallest flat roofs first (spread ≥ 140 m), then open ground
    for (const b of roofs) {
      if (lights.length >= nL * 3) break;
      if (b.h < 10 || !far(b.x, b.z, 140)) continue;
      lights.push(b.x, b.y + 0.3, b.z);
      used.push(b.x, b.z);
    }
    ground(lights, nL, R * 0.15, R * 1.05, 140);
    // guns: a third on roofs, the rest on the ground in rings
    for (let i = roofs.length - 1; i >= 0 && guns.length < Math.floor(nG / 3) * 3; i -= 3) {
      const b = roofs[i];
      if (b.h < 6 || !far(b.x, b.z, 90)) continue;
      guns.push(b.x, b.y + 0.2, b.z);
      used.push(b.x, b.z);
    }
    ground(guns, nG, R * 0.1, R * 1.2, 90);
    // siren posts: 4 around the centre
    for (let i = 0; i < 4; i++) {
      const a = (i / 4) * Math.PI * 2 + 0.4;
      const x = cx + Math.cos(a) * R * 0.5, z = cz + Math.sin(a) * R * 0.5;
      let y = this.gy;
      try {
        y = ctx.world.groundHeightAt(x, z);
      } catch {
        /* keep */
      }
      sirens.push(x, (Number.isFinite(y) ? y : this.gy) + 15, z);
    }
    return { lights, guns, sirens };
  }

  // ───────────────────────────── per frame ─────────────────────────────
  update(dt: number): void {
    const ctx = this.ctx;
    updateSquash(ctx.engine.camera);
    this.sprites.begin();
    if (this.active) {
      this.t += dt;
      if (this.phase === 'sirens' && this.t >= SCFG.sirensS) this.enterDefences(false);
      if (this.phase === 'defences' && this.t >= SCFG.defencesS) this.enterStream();
      if (this.t > SCFG.maxS) this.stop();
    }
    // targets
    const T = this.T;
    T.begin();
    if (this.active) {
      this.stream.collect(T);
      this.collectSky(T, this.ax, this.az, this.R + 3500);
      this.collectPlayer(T);
    } else if (this.gunAt) {
      const off = ctx.origin.offset;
      this.collectSky(T, this.gunAt.gx + off.x, this.gunAt.gz + off.z, 9000);
    }
    this.lights.update(dt, T, this.sprites);
    // the box barrage: at stream height over the centre while bombers are within 9 km
    if (this.active && this.flak.on) {
      const near = this.nearestBomber();
      const off = ctx.origin.offset;
      this.flak.barrage = near >= 0 && near < 9000 ? { x: this.ax - off.x, z: this.az - off.z, y: this.gy + SCFG.streamAlt, r: this.R } : null;
    }
    this.flak.update(dt, T, this.sprites);
    this.stream.update(dt, this.sprites, this.active);
    this.fighters.update(dt, this.sprites);
    this.parts.balloons?.update(dt, this);
    this.flares(dt);
    this.sprites.end();
    // the player in a cone: glare + warble
    const lit = this.active ? this.lights.playerLit : 0;
    this.setGlare(lit);
    if (lit > 0 && (this.toneT -= ctx.engine.realDt) <= 0) {
      this.toneT = 0.6;
      ctx.events.emit('lockTone', { state: lit > 1 ? 'lock' : 'seek' });
    }
    if (!lit && this.wasLit) ctx.events.emit('lockTone', { state: 'none' });
    this.wasLit = lit > 0;
    if (this.active) {
      const near = this.nearestBomber();
      this.sound.update(near, this.stream.alive, this.sirenOn && this.phase === 'sirens');
      const txt = `AIR RAID · ${this.stream.alive} bombers`;
      if (txt !== this.chipText) {
        this.chipText = txt;
        this.chip?.setLabel(txt);
      }
    } else this.sound.update(-1, 0, false);
  }

  /** Pathfinders: when a wave is 2.5 km from the centre, 6–8 parachute flares hang over the target and drift down. */
  private flares(dt: number): void {
    const S = this.stream;
    const off = this.ctx.origin.offset;
    if (this.active && S.waves > this.flareWave) {
      // the nearest live bomber of the stream to the centre (horizontal)
      let near = Infinity;
      for (let i = 0; i < S.n; i++) {
        if (!(S.flags[i] & 1) || S.flags[i] & 6) continue;
        const d = (S.ax[i] - this.ax) ** 2 + (S.az[i] - this.az) ** 2;
        if (d < near) near = d;
      }
      if (near < 2500 * 2500) {
        this.flareWave = S.waves;
        const n = 6 + Math.floor(Math.random() * 3);
        const a0 = Math.random() * 6.28;
        for (let k = 0; k < n && this.nfl < 24; k++) {
          const a = a0 + (k / n) * 6.28, r = 120 + Math.random() * this.R * 0.45;
          const o = this.nfl++ * 4;
          this.fl[o] = this.ax - off.x + Math.cos(a) * r;
          this.fl[o + 1] = this.gy + 1300 + Math.random() * 300;
          this.fl[o + 2] = this.az - off.z + Math.sin(a) * r;
          this.fl[o + 3] = -k * 0.6;
          this.flaresDropped++;
        }
        this.ctx.events.emit('toast', { text: '✨ Pathfinder flares over the target · the wave is 20 s out', ms: 2000 });
      }
    }
    if (!this.nfl) return;
    const F = this.fl;
    const spr = this.sprites;
    for (let i = 0; i < this.nfl; ) {
      const o = i * 4;
      F[o + 3] += dt;
      const age = F[o + 3];
      if (age > 75 || F[o + 1] < this.gy + 40 || !this.active) {
        this.nfl--;
        if (i !== this.nfl) F.copyWithin(o, this.nfl * 4, this.nfl * 4 + 4);
        continue;
      }
      i++;
      if (age < 0) continue;
      F[o + 1] -= 3.2 * dt;
      F[o] += 1.5 * dt;
      const fl = 0.85 + 0.15 * Math.sin(age * 23 + i * 3.7) * Math.sin(age * 7.1 + i);
      const k = Math.min(1, age * 2) * (age > 68 ? (75 - age) / 7 : 1);
      spr.glow(F[o], F[o + 1], F[o + 2], 38 * fl, 2.6 * k, 2.3 * k, 1.5 * k, 1);
      spr.glow(F[o], F[o + 1], F[o + 2], 9, 4 * k, 3.8 * k, 3.2 * k, 1);
      spr.smoke(F[o], F[o + 1] + 14, F[o + 2], 16, 0.3, 0.29, 0.27, 0.35 * k, (i * 0.13) % 1);
    }
  }

  private enterDefences(quick: boolean): void {
    const ctx = this.ctx;
    this.phase = 'defences';
    if (this.opts.lights !== false) this.lights.setOn(true);
    if (this.opts.balloons !== false) {
      this.parts.balloons?.setOn(true);
      if (quick) this.parts.balloons?.raiseNow();
    }
    if (this.opts.flak !== false) this.flak.on = true;
    ctx.events.emit('searchlight.phase', { phase: 'defences', ax: this.ax, az: this.az });
    if (!quick) ctx.events.emit('toast', { text: '🔦 Searchlights on · balloons going up · guns loading', ms: 2200 });
    if (quick) this.enterStream();
  }

  private enterStream(): void {
    this.phase = 'stream';
    if (this.opts.stream !== false) this.stream.start(this.opts.quick ? 1 : 4, this.opts.bombers ?? 0, !!this.opts.quick);
    // N09-b: the night fighters scramble with the first wave (phones only when asked)
    const nf = this.opts.fighters === false ? 0 : typeof this.opts.fighters === 'number' ? this.opts.fighters : this.opts.fighters ? Math.max(1, NightFighters.wanted(this.ctx)) : NightFighters.wanted(this.ctx);
    if (nf > 0 && this.opts.stream !== false) {
      const r = this.fighters.launch(nf);
      if (!r.startsWith('error')) this.ctx.events.emit('toast', { text: r, ms: 2200 });
    }
    this.ctx.events.emit('searchlight.phase', { phase: 'stream', ax: this.ax, az: this.az });
  }

  private nearestBomber(): number {
    const S = this.stream;
    const off = this.ctx.origin.offset;
    const c = this.ctx.engine.camera.position;
    let best = Infinity;
    for (let i = 0; i < S.n; i++) {
      if (!(S.flags[i] & 1) || S.flags[i] & 6) continue;
      const d2 = (S.ax[i] - off.x - c.x) ** 2 + (S.ay[i] - c.y) ** 2 + (S.az[i] - off.z - c.z) ** 2;
      if (d2 < best) best = d2;
    }
    return best === Infinity ? -1 : Math.sqrt(best);
  }

  /** Real sky planes (not the stream's own) over the raid: airliners blundering in, dogfighters, AI jets. */
  private collectSky(T: TargetList, ax: number, az: number, r: number): void {
    const st = this.ctx.skyTraffic;
    if (!st) return;
    const off = this.ctx.origin.offset;
    const cx = ax - off.x, cz = az - off.z;
    const lim = r * r;
    const all = st.all();
    for (let i = 0; i < all.length; i++) {
      const p = all[i];
      if (p.gone || p.hit || (this.active && p.type === 'bomber' && this.stream.owns(p.id)) || p.pos.y < this.gy + 150) continue;
      if ((p.pos.x - cx) ** 2 + (p.pos.z - cz) ** 2 > lim) continue;
      if (this.fighters.active && this.fighters.owns(p.id)) continue; // ours: the guns and lights leave them alone
      T.add(p.id, 'sky', p.pos.x, p.pos.y, p.pos.z, p.vel.x, p.vel.y, p.vel.z, p.id, -1, true);
    }
    // N09-b: AI helicopters over the raid (news / spawned hover helis): coned and shot at like any intruder
    const H = (this.ctx.features as unknown as { heli?: { helis?: readonly AiHeli[] } }).heli;
    const hl = H?.helis;
    if (!hl) return;
    for (let i = 0; i < hl.length; i++) {
      const h = hl[i];
      if (h.pilot === 'player' || h.crashed || h.disposed || h.lostBlades || !h.body || h.pos.y < this.gy + 150) continue;
      if ((h.pos.x - cx) ** 2 + (h.pos.z - cz) ** 2 > lim) continue;
      T.add(HELI_KEY + h.id, 'heli', h.pos.x, h.pos.y, h.pos.z, h.vel.x, h.vel.y, h.vel.z, -1, -1, true);
    }
  }

  private collectPlayer(T: TargetList): void {
    const ctx = this.ctx;
    const mode = ctx.game.mode as string;
    const off = ctx.origin.offset;
    const cx = this.ax - off.x, cz = this.az - off.z;
    if (mode === 'plane' && ctx.planes.active && !ctx.planes.crashed) {
      const s = ctx.planes.state;
      if (s.onGround || s.altitudeAgl < 120) return;
      if ((s.position.x - cx) ** 2 + (s.position.z - cz) ** 2 > (this.R + 4000) ** 2) return;
      T.add(PLAYER_KEY, 'player', s.position.x, s.position.y, s.position.z, s.velocity.x, s.velocity.y, s.velocity.z, -1, -1, true);
      return;
    }
    if (mode === 'heli' || mode === 'hero' || mode === 'jet') {
      const h = ctx.control.handoff(HO);
      if (h.agl < 120) return;
      if ((h.position.x - cx) ** 2 + (h.position.z - cz) ** 2 > (this.R + 4000) ** 2) return;
      T.add(PLAYER_KEY, mode === 'heli' ? 'heli' : 'hero', h.position.x, h.position.y, h.position.z, h.velocity.x, h.velocity.y, h.velocity.z, -1, -1, false);
    }
  }

  // ───────────────────────────── damage ─────────────────────────────
  private onBurst(x: number, y: number, z: number, heavy: boolean): void {
    const ctx = this.ctx;
    const c = ctx.engine.camera.position;
    const dc = Math.sqrt((x - c.x) ** 2 + (y - c.y) ** 2 + (z - c.z) ** 2);
    this.sound.crack(dc, heavy);
    const reach = heavy ? SCFG.reach88 : SCFG.reach40;
    const dmg = heavy ? SCFG.dmg88 : SCFG.dmg40;
    const T = this.T;
    for (let i = 0; i < T.n; i++) {
      const t = T.list[i];
      const d = Math.sqrt((t.pos.x - x) ** 2 + (t.pos.y - y) ** 2 + (t.pos.z - z) ** 2);
      if (d > reach) continue;
      const e = dmg * (1 - (d / reach) * 0.7);
      this.hitTarget(t, e, x, y, z);
    }
    this.parts.balloons?.burstNear(x, y, z, heavy ? 22 : 12);
  }

  /** Flak / the flak gun's shells hit a target with energy e at LOCAL (x, y, z). */
  hitTarget(t: RaidTarget, e: number, x: number, y: number, z: number): void {
    const ctx = this.ctx;
    if (t.kind === 'bomber' && t.skyId < 0) {
      this.stream.hit(t.bomber, e);
      return;
    }
    if (t.skyId >= 0) {
      const p = ctx.skyTraffic?.byId(t.skyId);
      if (!p || p.gone || p.hit) return;
      const part = nearestPart(p.visual, x, y, z);
      ctx.skyTraffic?.damage(t.skyId, part, e * 1.4, 'explosion');
      if (t.kind === 'bomber' && t.bomber >= 0) {
        this.stream.hp[t.bomber] -= e;
        if (this.stream.hp[t.bomber] <= 0) this.stream.shootDown(t.bomber);
      }
      return;
    }
    if (t.kind === 'heli' && t.key >= HELI_KEY) {
      const H = (ctx.features as unknown as { heli?: { damageHeli(part: string, amount: number, id?: number): boolean } }).heli;
      H?.damageHeli(Math.random() < 0.3 ? 'mainRotor' : Math.random() < 0.5 ? 'cabin' : 'engine', e * 0.8, t.key - HELI_KEY);
      return;
    }
    if (t.key === PLAYER_KEY) {
      if (t.kind === 'player') {
        const P = ctx.planes as unknown as PlaneSystem;
        const tr = P.currentTracked;
        const vis = ctx.planes.visual;
        if (tr && vis) {
          const part = nearestPart(vis, x, y, z);
          _p.set(x, y, z);
          ctx.breakup.damagePart?.(tr, part, e, { kind: 'explosion', at: _p, radius: 6, source: 'searchlight.flak' });
        }
      } else if (t.kind === 'heli') {
        const H = (ctx.features as unknown as { heli?: { damageHeli(part: string, amount: number, id?: number): boolean } }).heli;
        H?.damageHeli(Math.random() < 0.5 ? 'cabin' : 'engine', e * 0.8);
      }
      // shrapnel on the airframe
      if (this.shrapT <= ctx.engine.time) {
        this.shrapT = ctx.engine.time + 0.15;
        this.sound.shrapnel(3 + Math.round(e / 15));
        ctx.cameraRig.shake(Math.min(0.5, e / 120), 0.3);
        ctx.events.emit('vibrate', { pattern: [25] });
      }
    }
  }

  private setGlare(lit: number): void {
    const g = this.glare;
    if (!g) return;
    const want = lit > 0 ? Math.min(0.7, 0.26 + lit * 0.14) : 0; // N09-b: a blinding cone, still flyable on a phone
    this.glareK += (want - this.glareK) * Math.min(1, this.ctx.engine.realDt * 5);
    const k = Math.round(this.glareK * 100) / 100;
    const s = String(k);
    if (g.style.opacity !== s) {
      g.style.opacity = s;
      g.style.display = k > 0.01 ? 'block' : 'none';
    }
  }

  info(): Record<string, unknown> {
    const T = this.T;
    const coned: number[] = [];
    for (let i = 0; i < T.n; i++) if (T.list[i].lit) coned.push(T.list[i].key);
    return {
      active: this.active,
      phase: this.phase,
      t: Math.round(this.t),
      centre: { x: Math.round(this.ax), z: Math.round(this.az) },
      name: this.name,
      lights: this.lights.list.length,
      lightsOn: this.lights.anyOn,
      coned,
      batteries: this.flak.alive,
      bursts: this.flak.bursts,
      balloons: this.parts.balloons?.count ?? 0,
      cablesDown: this.parts.balloons?.down ?? 0,
      flares: this.flaresDropped,
      bombers: { alive: this.stream.alive, down: this.stream.down, waves: this.stream.waves, bombs: this.stream.bombsDropped },
      playerConed: this.lights.playerLit,
      fighters: this.fighters.info(),
    };
  }

  dispose(): void {
    if (this.active) this.stop(true);
    for (const o of this.offs) o();
    this.offs.length = 0;
    this.sprites.dispose();
    this.lights.dispose();
    this.flak.dispose();
    this.stream.dispose();
    this.fighters.dispose();
    this.sound.dispose();
    this.glare?.remove();
    this.glare = null;
    this.chip?.remove();
    this.chip = null;
  }
}

/** Raid target keys of AI helicopters: HELI_KEY + the heli's id. */
export const HELI_KEY = 200000;
/** The P05 helicopter fields we read (duck-typed, src/features/heli/Heli.ts). */
export interface AiHeli {
  id: number;
  pilot: string;
  crashed: boolean;
  disposed: boolean;
  lostBlades: boolean;
  body: unknown;
  pos: THREE.Vector3;
  vel: THREE.Vector3;
}

const HO = { position: new THREE.Vector3(), velocity: new THREE.Vector3(), yaw: 0, pitch: 0, agl: 0, grounded: true };

/** The part of a plane visual nearest a LOCAL point (its root's world matrix). */
export function nearestPart(vis: { root: THREE.Object3D; parts: readonly { name: string; kind: string; com: THREE.Vector3 }[] }, x: number, y: number, z: number): string {
  vis.root.updateMatrixWorld();
  _m.copy(vis.root.matrixWorld).invert();
  _v.set(x, y, z).applyMatrix4(_m);
  let best = 'fuselageCenter', bd = Infinity;
  for (const p of vis.parts) {
    if (p.kind === 'gear' || p.kind === 'misc') continue;
    const d = p.com.distanceToSquared(_v);
    if (d < bd) {
      bd = d;
      best = p.name;
    }
  }
  return best;
}
