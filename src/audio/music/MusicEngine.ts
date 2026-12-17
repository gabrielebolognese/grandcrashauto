import { clamp, lerp } from '../../core/math';
import type { GameState } from '../../core/events';
import type { GameContext } from '../../game/contracts';
import type { SfxBank } from '../bakes';
import type { Mixer } from '../Mixer';
import { MUSIC } from './config';
import { LAYERS, type LayerName, MusicSynth } from './Instruments';
import { BIOME_MOOD, degree, MAJOR, type Mood, type MoodId, MOODS, R, RING_MOOD, VICTORY_MOTIF, VICTORY_PROG } from './Moods';
import { playStinger, STINGER_LEN, type StingerKind } from './Stingers';

/** Layer gains per level (× MUSIC.layers). */
const LEVEL_MIX: Record<LayerName, readonly number[]> = {
  pad: [1, 0.9, 0.8, 0.7],
  lead: [1, 0.9, 0.7, 0.8],
  bass: [0, 1, 1, 1],
  perc: [0, 1, 1, 0.6],
  ost: [0, 0, 1, 0.85],
  drums: [0, 0, 0.4, 1],
  brass: [0, 0, 0, 1],
};

export const LEVEL_NAMES = ['calm', 'explore', 'tension', 'action'] as const;
export type DropPhase = 'none' | 'build' | 'cut' | 'hit';
const DROP_NAMES: readonly DropPhase[] = ['none', 'build', 'cut', 'hit'];

export interface MusicStateJson {
  on: boolean;
  volume: number;
  started: boolean;
  mood: MoodId;
  nextMood: MoodId;
  lock: string;
  level: number;
  levelName: string;
  intensity: number;
  target: number;
  bpm: number;
  bar: number;
  beat: number;
  drop: DropPhase;
  dueIn: number;
  osc: number;
  oscPeak: number;
  oscCap: number;
  skipped: number;
  taiko: number;
  victory: boolean;
  stingers: number;
  lastStinger: string;
  lastStingerAgo: number;
  /** T8-N06-b: the last stand's single sustained string note is sounding (owners holding it). */
  hush: boolean;
  hushOwners: string[];
}

/**
 * F14 · the dynamic soundtrack. A 16th-note grid scheduled `lookahead` s ahead on the AudioContext clock (the
 * ConcertSound pattern). Mood, level, tempo and layer crossfades change only on bar lines (moods on 4-bar lines).
 * Every `signalEvery` s it reads the game (speed, flight, homing, locks, chaos, recent blasts / fire / fights) into
 * an intensity 0..3 (attack / release smoothing), the biome at the camera into a mood, and the predicted impact into
 * THE DROP: build (risers, faster ostinato, snare roll) → silence `dropLead` s before the predicted time → the stinger
 * on the actual blast → silence-with-echo for `calmBars` → the calm theme fades back in. Real time (slow-mo doesn't
 * slow the music). Built in Audio.create (needs the AudioContext); owned and updated by Audio.
 */
export class MusicEngine {
  private synth: MusicSynth | null = null;
  private readonly offs: (() => void)[] = [];
  // clock
  private nextT = 0;
  private step = 0;
  private bar = 0;
  private stepDur = 60 / 92 / 4;
  private running = false;
  /** Last bar starts (ring of 4): time, beat index at that bar, beat length. For beatPhase(). */
  private readonly barT = new Float64Array(4).fill(-1);
  private readonly barBeat = new Float64Array(4);
  private readonly barLen = new Float64Array(4);
  private barN = 0;
  // mood / level
  mood: MoodId = 'coastal';
  private autoMood: MoodId = 'coastal';
  lockMood: MoodId | null = null;
  lockLevel: number | null = null;
  /** T8-N12 · a scene's mood (below the user's lock, above the biome) + its level, by owner. */
  private sceneOwner = '';
  private sceneMoodId: MoodId | null = null;
  private sceneLvl: number | null = null;
  level = 0;
  private I = 0;
  private target = 0;
  private bpm = 92;
  private chordRoot = 0;
  private prevMix: Record<LayerName, number> = { pad: 0, lead: 0, bass: 0, perc: 0, ost: 0, drums: 0, brass: 0 };
  private curMix: Record<LayerName, number> = { pad: 0, lead: 0, bass: 0, perc: 0, ost: 0, drums: 0, brass: 0 };
  private ring = 0;
  private biomeT = 0;
  // the drop
  private drop = 0; // 0 none · 1 build · 2 cut · 3 hit
  private dueAt = -1;
  private dueSrc = '';
  private cutAt = -1;
  private resumeAt = -1;
  private riserEnd = -1;
  private momentDue = -1;
  // memories (ctx time)
  private lastBlast = -1e9;
  private lastFire = -1e9;
  private lastFight = -1e9;
  private lastEvent = -1e9;
  private holdUntil = -1;
  private lastHit = -1e9;
  private chaos = 0;
  private taikoQ = 0;
  // victory lap
  private readonly buckets = new Float64Array(30);
  private bucketSec = 0;
  private victoryArmed = false;
  private victoryBars = 0;
  private victoryCool = -1e9;
  // misc
  private sigT = 0;
  private on = true;
  private gs: GameState = 'boot';
  stingers = 0;
  private lastStinger = '';
  private lastStingerAt = -1e9;
  // T8-N06-b: the last stand (one sustained string note while any owner holds it)
  private readonly holds = new Set<string>();
  private hushed = false;

  constructor(
    private readonly ctx: GameContext,
    private readonly ac: AudioContext,
    private readonly mixer: Mixer,
    private readonly bank: SfxBank,
  ) {
    const ev = ctx.events;
    this.offs.push(
      ev.on('blast', (e) => {
        const d = this.camDist(e.position);
        if (e.tier !== 'small' && d < 1500 + e.radius * 10) this.mark('blast');
        if (e.tier === 'huge' || e.tier === 'nuke' || (this.drop > 0 && e.tier === 'medium')) this.impact('blast', d);
      }),
      ev.on('explosion', (e) => {
        if (this.camDist(e.position) < 1200) this.mark('blast');
      }),
      ev.on('planeImpact', (e) => {
        if (e.replay || e.outcome === 'landing') return;
        this.mark('blast');
        if (e.outcome !== 'hardLanding') this.impact('planeImpact', this.camDist(e.position));
      }),
      ev.on('planeExplosion', (e) => {
        if (e.replay) return;
        this.mark('blast');
        if (e.kind === 'total' || e.kind === 'nuke') this.impact('planeExplosion', this.camDist(e.position));
      }),
      ev.on('meteorImpact', (e) => {
        this.mark('blast');
        if (!e.fragment) this.impact('meteor', this.camDist(e.position));
      }),
      ev.on('weaponFired', (e) => {
        if (this.camDist(e.position) < 120) this.mark('fire');
      }),
      ev.on('heroAction', (e) => {
        const k = e.kind;
        if (k === 'jab' || k === 'kick' || k === 'smash' || k === 'blast' || k === 'blastHit' || k === 'beam' || k === 'pound' || k === 'slam') this.mark('fight');
      }),
      ev.on('bigMoment', (e) => {
        this.lastEvent = this.ac.currentTime;
        const pa = Number(e.predictedAt);
        if (Number.isFinite(pa) && pa >= 1 && pa < 40 && (e.score ?? 0) >= 1.2 && this.camDist(e.position) < 4000) {
          const due = this.ac.currentTime + pa / Math.max(0.05, this.ctx.engine.timeScale);
          // a nearer (sooner) moment wins; a refresh of the same one moves it
          if (this.momentDue < 0 || due < this.momentDue || Math.abs(due - this.momentDue) < 3) this.momentDue = due;
        }
      }),
      ev.on('meteorIncoming', (e) => {
        if (e.size === 'small' || !(e.eta >= 1) || this.camDist(e.position) > 6000) return;
        const due = this.ac.currentTime + e.eta / Math.max(0.05, this.ctx.engine.timeScale);
        if (this.momentDue < 0 || due < this.momentDue) this.momentDue = due;
      }),
      ev.on('directorShot', (e) => {
        if (e.on && this.drop === 0 && this.ac.currentTime - this.lastStingerAt > 4) this.stinger('swell');
      }),
      ev.on('damage.destroyed', (e) => {
        this.lastEvent = this.ac.currentTime;
        if (e.kind === 'building') this.taikoQ = Math.min(MUSIC.taikoMax, this.taikoQ + 1);
      }),
      ev.on('damageTally', (e) => this.tally(e.delta)),
      ev.on('chaos.level', (e) => {
        this.chaos = clamp(Math.round(Number(e.level) || 0), 0, 4);
      }),
      ev.on('ringChanged', (e) => {
        this.ring = clamp(Math.round(Number(e.ring) || 0), 0, RING_MOOD.length - 1);
      }),
    );
    this.chaos = clamp(Math.round(Number(ctx.features.chaos?.level ?? 0)), 0, 4);
  }

  // ─────────────────────────────── public ───────────────────────────────
  setOn(on: boolean): void {
    this.on = on;
  }

  get isOn(): boolean {
    return this.on && MUSIC.enabled && (this.ctx.settings.values.musicVolume ?? 0.5) > 0.001;
  }

  /** Playing right now (on, started, the context running). */
  get playing(): boolean {
    return this.isOn && this.running && this.ac.state === 'running';
  }

  /** Beats elapsed (integer part = beat index, fraction = phase), or undefined when the music isn't playing. */
  beatPhase(): number | undefined {
    if (!this.playing) return undefined;
    const now = this.ac.currentTime;
    let best = -1;
    for (let i = 0; i < 4; i++) if (this.barT[i] >= 0 && this.barT[i] <= now && (best < 0 || this.barT[i] > this.barT[best])) best = i;
    if (best < 0) return undefined;
    return this.barBeat[best] + (now - this.barT[best]) / this.barLen[best];
  }

  /**
   * A stinger now (or `kind` 'auto' for a big moment: the drop's slam while one is armed, else a hit). Returns false
   * when the music is off (callers play their own sound then). F11's CineMix big-moment hit, F06's Apocalypse entry
   * and Y13's milestones ask here first.
   */
  stinger(kind: StingerKind | 'auto' | 'milestone' | 'apocalypse', score = 2): boolean {
    if (!this.playing || !this.synth) return false;
    const now = this.ac.currentTime;
    let k: StingerKind;
    if (kind === 'auto') {
      // the armed drop takes the moment itself (impact()); a lone big moment is a hit if it's big enough
      if (this.drop > 0 || now - this.lastStingerAt < 1.5) return true;
      if (score < MUSIC.hitScore || now - this.lastHit < MUSIC.hitGap) return true; // swallowed: not every moment hits
      this.lastHit = now;
      k = 'hit';
    } else if (kind === 'milestone') k = 'fanfare';
    else if (kind === 'apocalypse') k = 'choir';
    else k = kind;
    if (k === 'drop') {
      this.slam(now + 0.005, 'command');
      return true;
    }
    const t = k === 'choir' ? now + 1 : now + 0.005;
    const m = MOODS[this.mood];
    playStinger(this.synth, k, t, m.root, m.scale[2] === 3, MUSIC.stinger);
    if (k === 'choir' || k === 'hit') this.duckLayers(t, k === 'choir' ? 2.2 : 0.9);
    this.noteStinger(k);
    return true;
  }

  /**
   * T8-N06-b · the soundtrack drops to ONE sustained string note while any owner holds it (Exodus' last stand): the
   * layers fade out, the grid stays silent, the note swells. A drop's slam (the impact) releases every hold; the last
   * owner letting go brings the music back. Returns whether the music is playing (false = nothing to hear).
   */
  holdNote(owner: string, on: boolean): boolean {
    if (on) this.holds.add(owner);
    else this.holds.delete(owner);
    if (this.synth && this.running) this.syncHush(this.ac.currentTime);
    return this.playing;
  }

  private syncHush(now: number): void {
    const want = this.holds.size > 0;
    const s = this.synth;
    if (want === this.hushed || !s) return;
    this.hushed = want;
    const g = s.main.gain;
    if (typeof g.cancelAndHoldAtTime === 'function') g.cancelAndHoldAtTime(now);
    else {
      g.cancelScheduledValues(now);
      g.setValueAtTime(g.value, now);
    }
    if (want) {
      g.setTargetAtTime(0, now, 0.45);
      // the mood's root, around A3 (a cello / viola register under the city's sirens)
      let n = MOODS[this.mood].root;
      while (n < 52) n += 12;
      while (n > 63) n -= 12;
      s.holdString(true, now + 0.05, n);
      s.echo(true, now);
    } else {
      s.holdString(false, now, 1.6);
      if (this.drop !== 2 && this.drop !== 3) g.setTargetAtTime(1, now + 0.4, 0.9);
    }
  }

  setLock(word: string): string {
    const w = word.toLowerCase();
    if (w === 'auto') {
      this.lockMood = null;
      this.lockLevel = null;
      return 'auto';
    }
    const li = (LEVEL_NAMES as readonly string[]).indexOf(w);
    if (li >= 0) {
      this.lockLevel = li;
      this.lockMood = null;
      return w;
    }
    if (w === 'epic') {
      this.lockMood = 'epic';
      this.lockLevel = 3;
      return w;
    }
    if (w in MOODS) {
      this.lockMood = w as MoodId;
      this.lockLevel = null;
      return w;
    }
    return '';
  }

  get lockName(): string {
    if (this.lockMood === 'epic' && this.lockLevel === 3) return 'epic';
    if (this.lockMood) return this.lockMood;
    if (this.lockLevel !== null) return LEVEL_NAMES[this.lockLevel];
    return 'auto';
  }

  state(): MusicStateJson {
    const now = this.ac.currentTime;
    const s = this.synth;
    return {
      on: this.isOn,
      volume: this.ctx.settings.values.musicVolume ?? 0.5,
      started: this.running,
      mood: this.mood,
      nextMood: this.wantMood(),
      lock: this.lockName,
      level: this.level,
      levelName: LEVEL_NAMES[this.level],
      intensity: Math.round(this.I * 100) / 100,
      target: this.target,
      bpm: Math.round(this.bpm),
      bar: this.bar,
      beat: this.step >> 2,
      drop: DROP_NAMES[this.drop],
      dueIn: this.dueAt > 0 ? Math.round((this.dueAt - now) * 100) / 100 : -1,
      osc: s?.alive ?? 0,
      oscPeak: s?.peak ?? 0,
      oscCap: s?.cap ?? 0,
      skipped: s?.skipped ?? 0,
      taiko: this.taikoQ,
      victory: this.victoryArmed || this.victoryBars > 0,
      stingers: this.stingers,
      lastStinger: this.lastStinger,
      lastStingerAgo: this.lastStingerAt > 0 ? Math.round((now - this.lastStingerAt) * 100) / 100 : -1,
      hush: this.hushed,
      hushOwners: [...this.holds],
    };
  }

  /**
   * T8-N12 · a scene asks for a mood (and a level 0..3) while it runs: Clash's war drums. Below the user's lock, above
   * the biome / chaos. null = release (only the owner that set it).
   */
  sceneMood(owner: string, mood: MoodId | null, level?: number): void {
    if (mood === null) {
      if (this.sceneOwner === owner || !this.sceneOwner) {
        this.sceneOwner = '';
        this.sceneMoodId = null;
        this.sceneLvl = null;
      }
      return;
    }
    this.sceneOwner = owner;
    this.sceneMoodId = mood;
    this.sceneLvl = level === undefined ? null : clamp(Math.round(level), 0, 3);
  }

  /**
   * T8-N11 · a diegetic score ducks the soundtrack (Bassquake's PA near the stage): k = 0 silent … 1 untouched, by
   * owner (the lowest wins); null releases.
   */
  duck(owner: string, k: number | null): void {
    if (k === null) this.ducks.delete(owner);
    else this.ducks.set(owner, clamp(k, 0, 1));
    let m = 1;
    for (const v of this.ducks.values()) m = Math.min(m, v);
    this.duckK = m;
  }
  private readonly ducks = new Map<string, number>();
  private duckK = 1;

  /** Arm the victory lap by hand (`music victory`). */
  victory(): void {
    this.victoryArmed = true;
  }

  onState(to: GameState): void {
    this.gs = to;
    if (to === 'menu' || to === 'title' || to === 'garage') {
      this.resetDrop(true);
      this.taikoQ = 0;
    }
  }

  // ─────────────────────────────── per frame ───────────────────────────────
  update(realDt: number, state: GameState): void {
    this.gs = state;
    const ac = this.ac;
    const on = this.isOn;
    // the bus level: on/off, state ducks, engine rpm duck (the F11 boom duck is applied by the mixer)
    let lv = on ? MUSIC.level : 0;
    if (state === 'paused') lv *= MUSIC.paused;
    else if (state === 'garage') lv *= MUSIC.garage;
    else if (state === 'boot') lv = 0;
    const v = this.ctx.vehicle;
    if (state === 'driving' && this.ctx.game.mode === 'car' && v.active && (v.state.rpmNorm ?? 0) > MUSIC.rpmDuck) lv *= 0.63;
    lv *= this.duckK; // T8-N11
    this.mixer.music.level = lv;
    if (!on || ac.state !== 'running') {
      if (this.running) {
        this.running = false;
        this.synth?.padOn(false, ac.currentTime);
        if (this.hushed) {
          this.synth?.holdString(false, ac.currentTime, 57, 0.3);
          this.hushed = false;
        }
      }
      return;
    }
    if (!this.synth) {
      const phone = this.ctx.quality.isMobile || this.ctx.quality.level === 'low';
      this.synth = new MusicSynth(ac, this.mixer.buses.music.input, this.bank, phone);
    }
    const now = ac.currentTime;
    if (!this.running) {
      this.running = true;
      this.nextT = now + 0.08;
      this.step = 0;
      this.bar = 0;
      this.mood = this.wantMood();
      this.synth.setPad(MOODS[this.mood].pad, now);
      this.synth.main.gain.cancelScheduledValues(now);
      this.synth.main.gain.setValueAtTime(0, now);
      this.synth.main.gain.linearRampToValueAtTime(1, now + 2);
    }
    this.sigT -= realDt;
    if (this.sigT <= 0) {
      this.sigT = MUSIC.signalEvery;
      this.signals(MUSIC.signalEvery);
    }
    this.updateDrop(now);
    this.syncHush(now);
    // after the slam: the calm theme comes back on a fresh bar 1
    if (this.drop === 3) {
      if (now < this.resumeAt - MUSIC.lookahead) return;
      this.drop = 0;
      this.I = 0;
      this.level = 0;
      this.holdUntil = now + MUSIC.afterHold;
      this.nextT = Math.max(this.resumeAt, now + 0.02);
      this.step = 0;
      this.bar = 0;
      const g = this.synth.main.gain;
      g.cancelScheduledValues(now);
      g.setValueAtTime(0, this.nextT);
      if (!this.hushed) g.linearRampToValueAtTime(1, this.nextT + (60 / MOODS[this.mood].bpm[0]) * 4);
      this.synth.echo(true, this.nextT);
    }
    if (this.nextT < now - 0.2) this.nextT = now + 0.02; // tab was hidden / a long hitch: re-anchor
    const horizon = now + MUSIC.lookahead;
    let guard = 0;
    while (this.nextT < horizon && guard++ < 32) {
      this.schedule(this.nextT);
      this.nextT += this.stepDur;
      if (++this.step === 16) {
        this.step = 0;
        this.bar++;
      }
    }
  }

  // ─────────────────────────────── signals ───────────────────────────────
  private signals(dt: number): void {
    const { ctx } = this;
    const now = this.ac.currentTime;
    const st = this.gs;
    let t = 0;
    if (st === 'driving') {
      const mode = ctx.game.mode;
      const ev = now - this.lastEvent < MUSIC.calmAfter;
      if (mode === 'car' && ctx.vehicle.active) {
        const kmh = Math.abs(ctx.vehicle.state.speedKmh);
        if (kmh > MUSIC.calmKmh || (ev && kmh > 15)) t = 1;
        if (kmh > MUSIC.fastKmh) t = 2;
      } else if (mode === 'plane' && ctx.planes.active && !ctx.planes.crashed) {
        const ps = ctx.planes.state;
        const spd = ps.velocity.length();
        if (spd > 25) t = 1;
        if (ps.altitudeAgl < MUSIC.lowAgl && spd > MUSIC.lowSpeed && ps.altitudeAgl > 3) t = 2;
        this.synth?.lift(clamp(ps.altitudeAgl / 2500, 0, 1), this.ac.currentTime);
      } else {
        const hero = ctx.hero;
        if (hero?.active && hero.state.mode === 'air') t = 1;
        else if (ev) t = 1;
      }
      if (mode !== 'plane') this.synth?.lift(0, this.ac.currentTime);
      if (this.homing() > 0) t = Math.max(t, 2);
      const lock = ctx.weapons?.lock;
      if (lock && (lock.locked || lock.tone === 'seek')) t = Math.max(t, 2);
      if (this.dueAt > 0) t = Math.max(t, 2);
      if (this.chaos >= 1) t = Math.max(t, Math.min(3, this.chaos));
      if (now - this.lastFire < MUSIC.fireMemory || now - this.lastBlast < MUSIC.blastMemory || now - this.lastFight < MUSIC.fightMemory) t = 3;
      if (ctx.features.rival?.active) t = 3;
      if (now < this.holdUntil) t = 0;
    }
    this.target = t;
    const tau = t > this.I ? MUSIC.attack * 0.5 : MUSIC.release * 0.4;
    this.I += (t - this.I) * (1 - Math.exp(-dt / Math.max(0.05, tau)));
    // the biome under the camera (1 Hz: biomeDefAt samples the field)
    this.biomeT -= dt;
    if (this.biomeT <= 0) {
      this.biomeT = 1;
      this.autoMood = this.biomeMood();
    }
  }

  /** Mood the music wants now (lock > chaos Apocalypse > biome). */
  private wantMood(): MoodId {
    if (this.lockMood) return this.lockMood;
    if (this.sceneMoodId) return this.sceneMoodId;
    if (this.chaos >= 4 && this.gs === 'driving') return 'epic';
    return this.autoMood;
  }

  private biomeMood(): MoodId {
    const { ctx } = this;
    const p = ctx.engine.camera.position;
    try {
      const def = ctx.terrain?.biomeDefAt?.(p.x, p.z);
      const key = def?.ambience?.music;
      if (typeof key === 'string' && BIOME_MOOD[key]) {
        // the start city sits in ring 0: its own boulevard theme
        return BIOME_MOOD[key];
      }
    } catch {
      /* terrain not ready */
    }
    return RING_MOOD[this.ring] ?? 'coastal';
  }

  /** Seconds to your plane's homing impact (the gca homing target / the missiles' ram), -1 = none. */
  private homing(): number {
    const { ctx } = this;
    if (ctx.game.mode !== 'plane' || !ctx.planes.active || ctx.planes.crashed) return -1;
    const o = ctx.origin.offset;
    const ps = ctx.planes.state;
    let x: number;
    let y: number;
    let z: number;
    const h = ctx.commands.homingTarget;
    if (h && Number.isFinite(h.x + h.y + h.z)) {
      x = h.x - o.x;
      y = h.y;
      z = h.z - o.z;
    } else {
      const r = ctx.planes.ramTarget?.() ?? null;
      if (!r || !Number.isFinite(r.x + r.y + r.z)) return -1;
      x = r.x;
      y = r.y;
      z = r.z;
    }
    const dx = x - ps.position.x;
    const dy = y - ps.position.y;
    const dz = z - ps.position.z;
    const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
    const v = ps.velocity;
    // closing speed along the line of sight (a plane still turning toward it is not closing yet)
    const close = d > 1 ? (v.x * dx + v.y * dy + v.z * dz) / d : 0;
    if (close < 20) return -1;
    return d / close / Math.max(0.05, ctx.engine.timeScale);
  }

  private mark(kind: 'blast' | 'fire' | 'fight'): void {
    const now = this.ac.currentTime;
    this.lastEvent = now;
    if (now < this.holdUntil) return;
    if (kind === 'blast') this.lastBlast = now;
    else if (kind === 'fire') this.lastFire = now;
    else this.lastFight = now;
  }

  private camDist(p: { x: number; y: number; z: number }): number {
    const c = this.ctx.engine.camera.position;
    const dx = p.x - c.x;
    const dy = p.y - c.y;
    const dz = p.z - c.z;
    return Math.sqrt(dx * dx + dy * dy + dz * dz);
  }

  private tally(delta: number): void {
    if (!(delta > 0)) return;
    const sec = Math.floor(this.ac.currentTime);
    const n = this.buckets.length;
    if (sec - this.bucketSec >= n) this.buckets.fill(0);
    else for (let s = this.bucketSec + 1; s <= sec; s++) this.buckets[s % n] = 0;
    this.bucketSec = sec;
    this.buckets[sec % n] += delta;
    let sum = 0;
    const w = Math.min(n, Math.max(1, Math.round(MUSIC.victoryWindow)));
    for (let i = 0; i < w; i++) sum += this.buckets[(sec - i + n * 4) % n];
    if (sum > MUSIC.victoryDollars && this.ac.currentTime - this.victoryCool > 120) {
      this.victoryArmed = true;
      this.victoryCool = this.ac.currentTime;
    }
  }

  // ─────────────────────────────── the drop ───────────────────────────────
  private updateDrop(now: number): void {
    if (this.drop === 3) return;
    // the predicted impact: a homing plane (live ETA) or an announced big moment
    const eta = this.isOn && this.gs === 'driving' ? this.homing() : -1;
    if (eta > 0 && eta < 60) {
      this.dueAt = now + eta;
      this.dueSrc = 'homing';
    } else if (this.momentDue > 0 && this.momentDue > now - MUSIC.dropGrace) {
      this.dueAt = this.momentDue;
      this.dueSrc = 'moment';
    } else if (this.drop < 2) {
      this.dueAt = -1;
      this.momentDue = -1;
    }
    const s = this.synth;
    if (!s) return;
    if (this.dueAt > 0) {
      const left = this.dueAt - now;
      const barDur = this.stepDur * 16;
      if (this.drop === 0 && left > MUSIC.dropLead + 0.3 && left <= MUSIC.dropBars * barDur) {
        this.drop = 1;
        this.riserEnd = -1;
      }
      // the riser runs into the cut (once, re-planned if the moment moved by more than a beat)
      if (this.drop === 1 && left <= 2 * barDur && left > MUSIC.dropLead + 0.5) {
        const end = this.dueAt - MUSIC.dropLead;
        if (this.riserEnd < 0 || Math.abs(end - this.riserEnd) > this.stepDur * 4) {
          if (this.riserEnd < 0) s.riser(now + 0.02, end - now - 0.02, 1);
          s.roll(Math.max(now + 0.02, end - barDur * 0.5), Math.min(barDur * 0.5, end - now - 0.02), 0.9, true);
          this.riserEnd = end;
        }
      }
      if (this.drop <= 1 && left <= MUSIC.dropLead + MUSIC.lookahead + 0.05) {
        // cut to silence dropLead s before the moment (notes already scheduled past it are cut by the gain)
        this.cutAt = Math.max(now + 0.01, this.dueAt - MUSIC.dropLead);
        this.drop = 2;
        const g = s.main.gain;
        g.cancelScheduledValues(now);
        g.setValueAtTime(g.value, now);
        g.setTargetAtTime(0, this.cutAt, 0.012);
        s.echo(false, this.cutAt);
      }
      // nothing happened: back to the tension loop
      if (this.drop === 2 && now > this.dueAt + MUSIC.dropGrace) this.resumeFromCut(now);
    } else if (this.drop === 1) this.drop = 0;
    else if (this.drop === 2 && now > this.cutAt + MUSIC.dropLead + MUSIC.dropGrace) this.resumeFromCut(now);
  }

  private resumeFromCut(now: number): void {
    const s = this.synth;
    this.drop = 0;
    this.dueAt = -1;
    this.momentDue = -1;
    this.cutAt = -1;
    if (!s) return;
    if (this.hushed) return; // the last stand's string note keeps the floor
    const g = s.main.gain;
    g.cancelScheduledValues(now);
    g.setTargetAtTime(1, now, 0.06);
    s.echo(true, now);
  }

  private resetDrop(hard: boolean): void {
    if (this.drop === 2 || (hard && this.drop === 3)) this.resumeFromCut(this.ac.currentTime);
    this.drop = 0;
    this.dueAt = -1;
    this.momentDue = -1;
    this.resumeAt = -1;
  }

  /** A real impact happened (huge blast, plane crash, meteor). With a drop armed (or just missed): THE SLAM. */
  private impact(src: string, dist: number): void {
    if (!this.playing || this.gs !== 'driving') return;
    const now = this.ac.currentTime;
    const armed = this.drop === 1 || this.drop === 2 || (this.dueAt > 0 && Math.abs(now - this.dueAt) < 3);
    if (armed) this.slam(now + 0.005, src);
    else if (dist < 2500 && now - this.lastStingerAt > 3 && now >= this.holdUntil) this.stinger('auto', 2.5);
  }

  private slam(t: number, src: string): void {
    const s = this.synth;
    if (!s) return;
    const now = this.ac.currentTime;
    const m = MOODS[this.mood];
    // the impact ends the last stand: the held string note is cut by the slam
    if (this.hushed || this.holds.size) {
      s.holdString(false, now, 0.12);
      this.hushed = false;
      this.holds.clear();
    }
    const g = s.main.gain;
    g.cancelScheduledValues(now);
    g.setValueAtTime(g.value, now);
    g.setTargetAtTime(0, now, 0.01);
    playStinger(s, 'drop', t, m.root, m.scale[2] === 3, MUSIC.stinger);
    s.echo(true, t);
    this.drop = 3;
    this.dueAt = -1;
    this.momentDue = -1;
    this.taikoQ = 0;
    const calmBar = (60 / m.bpm[0]) * 4;
    this.resumeAt = t + STINGER_LEN.drop + MUSIC.calmBars * calmBar;
    this.noteStinger('drop');
    this.dueSrc = src;
  }

  private noteStinger(k: string): void {
    this.stingers++;
    this.lastStinger = k;
    this.lastStingerAt = this.ac.currentTime;
  }

  /** Pull the layers down under a stinger for `len` s (they come back by themselves). */
  private duckLayers(t: number, len: number): void {
    const s = this.synth;
    if (!s || this.drop >= 2 || this.hushed) return;
    const g = s.main.gain;
    g.cancelScheduledValues(t);
    g.setTargetAtTime(0.35, t, 0.03);
    g.setTargetAtTime(1, t + len, 0.4);
  }

  // ─────────────────────────────── the grid ───────────────────────────────
  private schedule(t: number): void {
    const s = this.synth!;
    const st = this.step;
    if (st === 0) this.onBar(t);
    // the last stand: one held string note, nothing else
    if (this.hushed) return;
    // the drop: nothing past the cut, nothing during the slam
    if (this.drop === 3 || (this.drop === 2 && t >= this.cutAt - 0.005)) return;
    const m = MOODS[this.mood];
    const lvl = this.level;
    const build = this.drop >= 1;
    const vic = this.victoryBars > 0;
    const scale = vic ? MAJOR : m.scale;
    const sd = this.stepDur;
    const cr = this.chordRoot;
    const on = (l: LayerName) => this.curMix[l] > 0.01 || this.prevMix[l] > 0.01;
    const deg = (d: number) => degree(m.root, scale, d);

    // the pad gate (neon)
    if (m.pad === 'gated' && (st & 1) === 0) s.gate(t, sd * 2);

    // lead: motif (or arps)
    if (on('lead')) {
      if (m.lead === 'arp' && !vic) {
        const every = lvl >= 1 ? 1 : 2;
        if (st % every === 0) {
          const k = (st / every) & 3;
          const d = k === 3 ? cr + 7 : cr + k * 2;
          s.arp(t, deg(d) + m.leadOct, 0.8 + (st % 4 === 0 ? 0.25 : 0), sd * every * 0.9);
        }
      } else {
        const motif = vic ? VICTORY_MOTIF : m.motif;
        const idx = (this.bar & 1) * 16 + st;
        const n = motif[idx];
        if (n !== undefined && n !== R) {
          let len = 1;
          while (len < 8 && motif[(idx + len) % motif.length] === R) len++;
          const note = deg(cr + n) + m.leadOct;
          const vel = 0.75 + (st === 0 ? 0.2 : 0) + lvl * 0.05;
          const kind = vic ? 'horn' : m.lead;
          if (kind === 'bell') s.bell(t, note, vel, 'bell');
          else if (kind === 'glass') s.bell(t, note, vel, 'glass');
          else if (kind === 'toy') {
            if (lvl >= 1) s.kazoo(t, note - 12, vel, sd * len * 0.9);
            else s.bell(t, note, vel, 'toy');
          } else if (kind === 'pluck') s.pluck(t, note, vel);
          else s.horn(t, note, vel, Math.min(2, sd * len * 0.95));
        }
      }
    }

    // bass
    if (on('bass')) {
      const b = m.bass[st];
      if (b) {
        const root = deg(cr) - 12;
        const note = b === 5 ? deg(cr + 4) - 12 : b === 8 ? root + 12 : root;
        let len = 1;
        while (len < 8 && st + len < 16 && !m.bass[st + len]) len++;
        s.bass(t, note, 0.9, sd * Math.min(len, m.id === 'eerie' ? 8 : 4), m.kit === 'synth' || m.kit === 'house');
      }
    }

    // soft percussion (level 1+)
    if (on('perc')) this.perc(t, st, m, lvl);

    // tension: ostinato strings + the pulse (faster while a drop builds)
    if (on('ost')) {
      const fast = build || lvl >= 3;
      if (fast || (st & 1) === 0) {
        const k = (fast ? st : st >> 1) & 3;
        const d = cr + (k === 1 ? 2 : k === 3 ? 4 : 0) + (k === 2 ? 7 : 0);
        s.ost(t, deg(d) + 12, build ? 0.9 : 0.75, sd * (fast ? 0.85 : 1.6));
      }
      if (st % 4 === 0) s.pulse(t, deg(cr) - 12, 0.8);
      // a riser into every 4th bar line at tension (the drop plans its own)
      if (!build && lvl === 2 && (this.bar & 3) === 3 && st === 0) s.riser(t, sd * 16, 0.6);
    }

    // full drums (level 3, or the build's pulse at 2)
    if (on('drums')) this.drums(t, st, m, lvl, build);

    // brass stabs
    if (on('brass') && (st === 0 || (st === 6 && m.kit !== 'low') || (vic && st === 8))) {
      const c = this.chordNotes(m, scale, cr, 12);
      s.stab(t, c, st === 0 ? 1 : 0.7, sd * 2.5);
    }

    // building collapses → taiko on the beat (a chain of them becomes a fill)
    if (this.taikoQ > 0 && (st % 4 === 0 || (this.taikoQ >= 3 && (st & 1) === 0))) {
      this.taikoQ--;
      s.taiko(t, 0.85);
    }
  }

  private perc(t: number, st: number, m: Mood, lvl: number): void {
    const s = this.synth!;
    switch (m.kit) {
      case 'pop':
        if ((st & 1) === 0) s.tick(t, st % 4 === 2 ? 0.9 : 0.5);
        if (lvl < 3 && st === 12) s.snare(t, 0.35, true);
        break;
      case 'toms':
        if ((st & 1) === 0) s.tick(t, 0.5);
        if (lvl < 3 && (st === 0 || st === 10)) s.tom(t, MOODS.wild.root - 7, 0.5, s.layer.perc);
        break;
      case 'low':
        if (st % 4 === 2) s.tick(t, 0.6);
        if (lvl < 3 && st === 0) s.tom(t, 36, 0.6, s.layer.perc);
        break;
      case 'bouncy':
        if (st % 4 === 2) s.tick(t, 0.9, true);
        if (lvl < 3 && st % 8 === 0) s.kick(t, 0.45, false, s.layer.perc);
        break;
      case 'synth':
        if (st % 4 === 2) s.hat(t, 0.9, true);
        if (lvl < 3 && st % 8 === 0) s.kick(t, 0.55, false, s.layer.perc);
        break;
      case 'epic':
        if ((st & 1) === 0) s.tick(t, 0.6);
        if (lvl < 3 && (st === 0 || st === 8)) s.tom(t, 38, 0.7, s.layer.perc);
        break;
      case 'war':
        if (lvl < 3 && (st === 0 || st === 8 || st === 11)) s.taiko(t, st === 0 ? 0.85 : 0.55);
        if ((st & 3) === 2) s.tick(t, 0.4, true);
        break;
      case 'house': // T8-N11-b: the festival heard from afar (off-beat hats, a muffled kick under it)
        if (st % 4 === 2) s.hat(t, 0.8, true);
        if (lvl < 3 && st % 4 === 0) s.kick(t, 0.4, true, s.layer.perc);
        break;
    }
  }

  private drums(t: number, st: number, m: Mood, lvl: number, build: boolean): void {
    const s = this.synth!;
    if (lvl < 3) {
      // tension: just a heartbeat kick (and the build's snare roll in its last bar)
      if (st === 0 || st === 8) s.kick(t, 0.7, m.kit === 'low');
      if (build && this.dueAt > 0 && this.dueAt - t < this.stepDur * 16) s.snare(t, 0.25 + 0.6 * (1 - (this.dueAt - t) / (this.stepDur * 16)));
      return;
    }
    const fill = (this.bar & 3) === 3 && st >= 12;
    switch (m.kit) {
      case 'pop':
        if (st === 0 || st === 8 || st === 10) s.kick(t, 0.9);
        if (st === 4 || st === 12) s.snare(t, 0.9);
        s.hat(t, (st & 1) === 0 ? 0.8 : 0.4, false, s.layer.drums);
        break;
      case 'toms':
        if (st === 0 || st === 6 || st === 8) s.kick(t, 0.9);
        if (st === 4 || st === 12) s.snare(t, 0.8);
        if (fill || st === 14) s.tom(t, 43 - (st & 3) * 3, 0.8);
        else if ((st & 1) === 0) s.hat(t, 0.6, false, s.layer.drums);
        break;
      case 'low':
        if (st === 0 || st === 10) s.kick(t, 1, true);
        if (st === 8) s.taiko(t, 0.6);
        if (st === 12) s.snare(t, 0.6);
        if (st % 4 === 2) s.hat(t, 0.6, false, s.layer.drums);
        if (fill) s.tom(t, 40 - (st & 3) * 2, 0.7);
        break;
      case 'bouncy':
        if (st === 0 || st === 8) s.kick(t, 0.9);
        if (st === 4 || st === 12) s.snare(t, 0.7, true);
        if (st % 4 === 2) s.hat(t, 0.8, true, s.layer.drums);
        if (fill && (st & 1) === 0) s.tom(t, 55 - (st & 3) * 2, 0.6);
        break;
      case 'synth':
        if (st % 4 === 0) s.kick(t, 1);
        if (st === 4 || st === 12) s.snare(t, 0.9, true);
        s.hat(t, st % 4 === 2 ? 0.9 : 0.35, st % 4 === 2, s.layer.drums);
        break;
      case 'house': // T8-N11-b: four on the floor, claps on 2 and 4, off-beat open hats, a roll into every 4th bar
        if (st % 4 === 0) s.kick(t, 1, st === 0);
        if (st === 4 || st === 12) s.snare(t, 0.85, true);
        if (fill && (st & 1) === 0) s.snare(t, 0.35 + 0.15 * (st - 12), true);
        s.hat(t, st % 4 === 2 ? 0.95 : 0.3, st % 4 === 2, s.layer.drums);
        break;
      case 'war':
        if (st === 0 || st === 3 || st === 6 || st === 8 || st === 10 || st === 12 || st === 14) s.taiko(t, st === 0 || st === 8 ? 1 : 0.7);
        if (st === 4 || st === 12) s.timpani(t, m.root - 12, 0.85);
        if (fill) s.tom(t, 40 - (st & 3) * 2, 0.8);
        break;
      case 'epic':
        if (st === 0 || st === 3 || st === 6 || st === 8 || st === 11 || st === 14) s.kick(t, 1, st === 0 || st === 8);
        if (st === 4 || st === 12) s.snare(t, 1);
        if ((st & 1) === 0 && !fill) s.hat(t, 0.6, false, s.layer.drums);
        if (fill) s.tom(t, 45 - (st & 3) * 3, 0.9);
        break;
    }
  }

  /** Bar line: mood (4-bar lines), level, tempo, layer crossfades, the chord. */
  private onBar(t: number): void {
    const s = this.synth!;
    const want = this.wantMood();
    const moodLine = (this.bar & 3) === 0 || (this.lockMood !== null && this.lockMood !== this.mood);
    if (want !== this.mood && moodLine) {
      this.mood = want;
      this.bar = 0;
      s.setPad(MOODS[want].pad, t);
    }
    const m = MOODS[this.mood];
    // level: the smoothed intensity, the lock, the build (≥ tension), the victory lap (calm, once)
    let lvl = clamp(Math.floor(this.I + 0.5), 0, 3);
    if (this.lockLevel !== null) lvl = this.lockLevel;
    else if (this.sceneLvl !== null && this.sceneMoodId === this.mood) lvl = this.sceneLvl;
    if (this.drop >= 1 && this.drop <= 2) lvl = Math.max(lvl, 2);
    if (this.mood === 'epic') lvl = Math.max(lvl, 2);
    this.level = lvl;
    if (this.victoryBars > 0) this.victoryBars--;
    else if (this.victoryArmed && lvl === 0 && (this.bar & 3) === 0) {
      this.victoryArmed = false;
      this.victoryBars = 8;
    }
    const vic = this.victoryBars > 0;
    // tempo (bar lines only)
    this.bpm = lerp(m.bpm[0], m.bpm[1], lvl / 3) * clamp(MUSIC.tempo, 0.5, 2);
    this.stepDur = 60 / this.bpm / 4;
    const barDur = this.stepDur * 16;
    // the bar history for beatPhase()
    const i = this.barN++ & 3;
    const prev = (i + 3) & 3;
    this.barBeat[i] = this.barT[prev] >= 0 ? this.barBeat[prev] + 4 * Math.max(1, Math.round((t - this.barT[prev]) / (this.barLen[prev] * 4))) : 0;
    this.barT[i] = t;
    this.barLen[i] = this.stepDur * 4;
    // layer crossfades over one bar
    for (const n of LAYERS) {
      this.prevMix[n] = this.curMix[n];
      let k = LEVEL_MIX[n][lvl];
      if (vic && n === 'brass') k = 0.7;
      this.curMix[n] = k;
      const g = s.layer[n].gain;
      g.cancelScheduledValues(t);
      g.setTargetAtTime(k * (MUSIC.layers as Record<LayerName, number>)[n], t, barDur / 4);
    }
    // the chord
    const prog = vic ? VICTORY_PROG : m.prog;
    this.chordRoot = prog[this.bar % prog.length];
    s.chord(t, this.chordNotes(m, vic ? MAJOR : m.scale, this.chordRoot, 0), m.pad === 'gated' ? 0.01 : 0.08);
  }

  private readonly _c = [0, 0, 0];
  /** Pad / stab voicing of the chord on degree `d` (shared array). */
  private chordNotes(m: Mood, scale: readonly number[], d: number, up: number): number[] {
    const c = this._c;
    if (m.voicing === 'fifths') {
      c[0] = degree(m.root, scale, d) + up;
      c[1] = c[0] + 7;
      c[2] = c[0] + 12;
    } else {
      c[0] = degree(m.root, scale, d) + up;
      c[1] = degree(m.root, scale, d + 2) + up;
      c[2] = degree(m.root, scale, d + 4) + up;
    }
    return c;
  }

  dispose(): void {
    for (const off of this.offs) off();
    this.offs.length = 0;
    this.synth?.dispose();
    this.synth = null;
    this.mixer.music.level = 0;
  }
}

declare module '../../game/contracts' {
  interface IAudio {
    /** F14 (T8): the dynamic soundtrack. Null until the AudioContext exists (first click / key / tap). */
    music?: MusicEngine | null;
  }
}
