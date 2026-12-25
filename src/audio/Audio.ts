import { REACT } from '../features/reactions/config';
import * as THREE from 'three';
import { CONFIG, type QualityLevel } from '../config';
import { clamp, damp, lerp } from '../core/math';
import type { GameEvents, GameState } from '../core/events';
import type { GameContext, IAudio } from '../game/contracts';
import type { CarModelId } from '../vehicle/CarBuild';
import type { DistrictId } from '../world/types';
import { Ambience } from './Ambience';
import { ConcertSound } from './ConcertSound';
import { Baker } from './Baker';
import { CINE } from './cine/config';
import { registerCineSound } from './cine/register';
import { CreakSounds } from './cine/Creaks';
import { CineMix } from './cine/CineMix';
import { ShipSounds } from './cine/ShipSounds';
import { FireSounds } from './cine/FireSounds';
import { IceSounds } from './cine/IceSounds';
import { FireworkSounds } from './cine/FireworkSounds';
import { CircusSounds } from './cine/CircusSounds';
import { ParadeSounds } from './cine/ParadeSounds';
import { FestivalSounds } from './cine/FestivalSounds';
import { BassquakeSounds } from './cine/BassquakeSounds';
import { ExodusSounds } from './cine/ExodusSounds';
import { TideSounds } from './cine/TideSounds';
import { ClashSounds } from './cine/ClashSounds';
import { GroundSounds } from './cine/GroundSounds';
import { VortexSounds } from './cine/VortexSounds';
import { BulwarkSounds } from './cine/BulwarkSounds';
import { SkyRecordSounds } from './cine/SkyRecordSounds';
import { SirenSounds } from './cine/SirenSounds';
import { TrafficSounds } from './cine/TrafficSounds';
import { WeaponSounds } from './cine/WeaponSounds';
import { emptyBank, toBuffer, type BakeKind, type SfxBank } from './bakes';
import { EngineSound } from './EngineSound';
import { HeroWind } from './HeroWind';
import { CrowdBed } from './CrowdBed';
import { HeroBeamSound } from './HeroBeamSound';
import { HeroFormSound } from './HeroFormSound';
import { HeroOrbSound } from './HeroOrbSound';
import { Mixer, type DuckState } from './Mixer';
import { PlaneSounds } from './PlaneSounds';
import { Sfx, type Held } from './Sfx';
import { VehicleSounds } from './VehicleSounds';
import { Listener, TAPE, VoicePool, audioStats, type Vec3Like } from './Voices';
import { RIVAL } from '../features/hero-rival/config';
/** H09: the fight-drum pattern (16 eighths, level per stroke, 0 = rest). */
const FIGHT_DRUM = [1, 0, 0, 0.5, 0.7, 0, 0.5, 0, 1, 0, 0.5, 0.5, 0.7, 0, 0.8, 0.4];
import { WeatherSounds } from './WeatherSounds';
import { MusicEngine } from './music/MusicEngine';
import { len2 } from '../npc/nogc';

const _rv = new THREE.Vector3();
/** F15 crack: CineMix takes the Mach from the event, the velocity is unused. */
const ZERO_V3 = new THREE.Vector3();

type DuckPreset = { engine: number; sfx: number; ambience: number; cutoff: number };

/** A sound waiting for its sound-wave to reach the listener (distance / speed of sound). */
interface Delayed {
  at: number; // ctx time
  pos: THREE.Vector3; // LOCAL coords (shifted on originShift)
  dist: number;
  fn: (pos: THREE.Vector3, dist: number) => void;
}

/**
 * Procedural Web Audio (SPEC §12, PART2 §7/§12, PART3 §4/§6/§7). No audio files: everything is synthesized or baked
 * in code at runtime.
 *
 * Lifecycle: the AudioContext is created lazily on the first real user gesture (or unlock() while one is active),
 * resumed on any later gesture (iOS 'interrupted'/'suspended' quirks), suspended while the tab is hidden.
 * Buffers (noise, explosion, debris, fire, glass, crunch, tear, thunder, rain, reverb IR, engine loops) are baked
 * progressively, one job per frame within a small budget.
 *
 * Modules: Mixer (buses, compressor/limiter, reverb, tunnel echo, state ducking), EngineSound, VehicleSounds
 * (tyres, road, wet spray, wind, scrape, horn, turbo, landing), PlaneSounds (engines, wind, fire, cockpit tones),
 * WeatherSounds (rain, roof, wipers, wind howl), Sfx (one-shots), Ambience (city bed, ocean, birds, crowd).
 *
 * Floating origin: positional audio is computed from LOCAL positions relative to the camera every frame; the only
 * cached world positions (delayed booms, held voices, scrape, plane engines) are shifted on 'originShift'.
 */
export class Audio implements IAudio {
  readonly name = 'audio';
  unlocked = false;
  private ac: AudioContext | null = null;
  private mixer: Mixer | null = null;
  private pool: VoicePool | null = null;
  private sfx: Sfx | null = null;
  private engine: EngineSound | null = null;
  private veh: VehicleSounds | null = null;
  private amb: Ambience | null = null;
  private concert: ConcertSound | null = null;
  private stageV = new THREE.Vector3();
  private plane: PlaneSounds | null = null;
  /** H01: wind rush while you are the ki hero. */
  private heroWind: HeroWind | null = null;
  /** C07: the skydiving wind (freefall roar, wingsuit howl near the rock, the canopy's flutter). */
  private skyWind: HeroWind | null = null;
  /** T8-N01 Atlas gale breath: a deep roaring wind, rising. */
  private galeWind: HeroWind | null = null;
  /** C04: the crowd's panic / cheer beds. */
  private crowdBed: CrowdBed | null = null;
  /** H02: the Nova Beam's held hum / roar. */
  private heroBeam: HeroBeamSound | null = null;
  private heroForm: HeroFormSound | null = null;
  private heroOrb: HeroOrbSound | null = null;
  /** H02: beam bites crack at most every 0.45 s (the roar carries the rest). */
  private beamHitAt = -1;
  /** H03 Storm Rush: last rush tick (ctx time): ≤ ~28 per second. */
  private rushTickAt = -1;
  private weather: WeatherSounds | null = null;
  /** F11 slice 1: R04 traffic horn waves + pileup crunches (IAudio.cineTraffic: `sound` command, agent state). */
  cineTraffic: TrafficSounds | null = null;
  /** F11 slice 2: X01 weapon sounds (shots, hits, snaps, casings, minigun loop, laser, bomb whistles, lock tone). */
  cineWeapons: WeaponSounds | null = null;
  /** F11 slice 3: sirens (attachable + unseen responders), F06 chaos levels (air-raid towers, stinger, alert), EMP. */
  cineSirens: SirenSounds | null = null;
  /** F11 slice 4: creaks & giant falls (W04 giants, D03 topples, D02 towers): crack, groan, crown roar, rolling impact. */
  cineCreaks: CreakSounds | null = null;
  /** F11 slice 5: ships (T7 SH02): hulls boom / ring / grind, horns echo off cliffs and the city, the engine room answers. */
  cineShips: ShipSounds | null = null;
  /** F11 slice 6: wildfire (T6 D05): the nearest fires roar / crackle / pop at their edge, whirls howl, ignitions WHOOMP. */
  cineFire: FireSounds | null = null;
  cineIce: IceSounds | null = null;
  /** Y10: fireworks (mortar thumps, whistles, bursts + echoes, crackle; distance-delayed, token-bucketed). */
  cineFireworks: FireworkSounds | null = null;
  /** T8-N03: the circus band, calliope, Globe engines, cannon and canvas. */
  cineCircus: CircusSounds | null = null;
  /** T8-N02: the balloon parade (marching band, hole hisses, pops, the gasp). */
  cineParade: ParadeSounds | null = null;
  cineFestival: FestivalSounds | null = null;
  cineBassquake: BassquakeSounds | null = null;
  /** T8-N06: Exodus (jam horn chorus, alarm wave, panic bed, air-raid poles). */
  cineExodus: ExodusSounds | null = null;
  cineTide: TideSounds | null = null;
  cineClash: ClashSounds | null = null;
  /** T8-N04: Groundbreaker (earth tearing, held rock groan, slab whoosh / crunch). */
  cineGround: GroundSounds | null = null;
  cineVortex: VortexSounds | null = null;
  /** T8-N10: Bulwark (the dome's held tone, glass gongs, inhale, release, shard tinkle). */
  cineBulwark: BulwarkSounds | null = null;
  /** T8-N09: Thousand-Way (ship drone, freefall wind bed, whoop, canopy-snap ripple, shutter, cheers). */
  cineSkyRecord: SkyRecordSounds | null = null;
  /** F11 core mix: sub layer, pressure duck + ear ring + glass rain, slow-mo stretch, sonic booms, Doppler, hits. */
  cineMix: CineMix | null = null;
  /** F14: the dynamic soundtrack (music bus). Null until the AudioContext exists. */
  music: MusicEngine | null = null;
  /** F11 silence beat: a far huge / nuke flash empties the ambience until its wave arrives (ctx time, depth). */
  private silenceUntil = -1;
  private silenceDepth = 1;
  /** F02 alarm chorus: start times (ctx time) of the alarms it set off (≤ 8 at once). */
  private readonly shockAlarms = new Float64Array(8).fill(-1e9);
  private readonly listener = new Listener();
  private readonly bank: SfxBank = emptyBank();
  private baker: Baker | null = null;
  private state: GameState = 'boot';
  private readonly duck: DuckState = { engine: 0, sfx: 0, ambience: 0, cutoff: 20000 };
  private explosionT = -100;
  private fire: Held | null = null;
  private fireStartAt = -1;
  private pendingStart = false;
  private hiddenSuspended = false;
  private failed = false;
  private resuming = false;
  private district: DistrictId = 'downtown';
  private districtT = 0;
  private delayed: Delayed[] = [];
  private tunnel = 0;
  private tunnelRaw = 0;
  private tunnelT = 0;
  private turboEvt = false;
  private oceanT = 0;
  private ocean = { dist: 1e9, dirX: 0, dirZ: 1 };
  private readonly tmpV = new THREE.Vector3();
  private readonly camPos = new THREE.Vector3();

  /** H09 fight drums: seconds to the next 8th, step counter. */
  private drumT = 0;
  private drumN = 0;

  constructor(private ctx: GameContext) {}

  init(): void {
    const ev = this.ctx.events;
    ev.on('userGesture', () => this.unlock());
    ev.on('stateChanged', ({ to }) => this.onState(to));
    ev.on('impact', (e) => this.live()?.impact(e));
    ev.on('scrape', (e) => {
      if (this.live()) this.veh?.scrape(e);
    });
    ev.on('horn', (e) => this.onHorn(e.on, e.position));
    ev.on('explosion', (e) => this.onExplosion(e));
    ev.on('blast', (e) => this.onBlast(e));
    // F02: a pure air blast booms (a blast's own boom comes with 'blast'), the front muffles the world, alarms start
    ev.on('shockwave.spawned', (e) => {
      if (!e.pure || !this.live()) return;
      const R = e.tier === 'nuke' ? 120 : e.tier === 'huge' ? 30 : e.tier === 'medium' ? 8 : 3;
      const far = CONFIG.audio.farMaxDistance;
      if (e.tier === 'small' || e.tier === 'medium') this.later(e.position, (p) => this.sfx?.bang(p, R * 1.4), far);
      else this.later(e.position, (p) => this.sfx?.bigBoom(p, R, e.tier === 'nuke' ? 'nuke' : 'blast'), far * (e.tier === 'nuke' ? 3 : 1.5));
    });
    ev.on('fx.extinguished', (e) => {
      // T8 (R06 ask): hoses on fire → steam hiss, ≤ 3 per second so a spraying cannon doesn't machine-gun it
      if (!this.ac || this.ac.currentTime < this.hissAt) return;
      this.hissAt = this.ac.currentTime + 0.33;
      this.live()?.steamHiss(e.position, e.size);
    });
    // F02 → F11: the front passing the camera punches the air out of the mix (CineMix pressure duck)
    ev.on('shockwave.front', (e) => this.cineMix?.front(e.strength));
    // F11 core: F08 bullet time, sonic booms (F15 jets, F04 meteors, gravity gun), big moments, falling trees
    ev.on('slowmo', (e) => this.cineMix?.onSlowmo(e));
    ev.on('sonicBoom', (e) => {
      if (this.live()) this.cineMix?.onSonicBoom(e);
    });
    // F15: the boom carpet swept over the listener: the N-wave crack right here (no distance delay)
    ev.on('aerofx.crack', (e) => {
      if (!this.live()) return;
      if (this.cineMix && CINE.sonicBoom.enabled) this.cineMix.onSonicBoom({ position: e.position, velocity: ZERO_V3, mach: e.mach });
      else this.live()?.sonicBoom(e.position, Math.min(1.3, 0.8 + 0.3 * e.overpressure));
    });
    ev.on('bigMoment', (e) => {
      if (this.live() && this.state === 'driving') this.cineMix?.onBigMoment(e);
    });
    ev.on('damage.destroyed', (e) => {
      if (this.live()) this.cineMix?.onDestroyed(e);
    });
    ev.on('shockwave.alarm', (e) => {
      const ac = this.ac;
      if (!ac || !this.live()) return;
      const A = this.shockAlarms;
      const dur = CONFIG.audio.impacts.alarmSeconds;
      let slot = -1;
      for (let i = 0; i < A.length; i++) if (ac.currentTime - A[i] > dur) slot = i;
      if (slot < 0) return;
      A[slot] = ac.currentTime;
      this.later(e.position, (p) => this.live()?.alarm(p));
    });
    ev.on('carReset', () => this.onCarReset());
    ev.on('carSpawned', (e) => {
      this.engine?.ensureBaked(e.build.model);
      this.pendingStart = true;
    });
    // T6 hook (stall): the engine dies on a stall (two dying coughs), the starter cranks it back (src/vehicle/Stall.ts)
    ev.on('vehicle.stall', (e) => {
      if (e.phase === 'crank') this.pendingStart = true;
      if (e.phase !== 'dead') return;
      this.pendingStart = false;
      this.engine?.stall();
      const s = this.live();
      const p = this.ctx.vehicle.state.position;
      if (s && this.ac) for (let i = 0; i < 2; i++) s.pop(this.ac.currentTime + 0.08 + i * (0.12 + Math.random() * 0.1), 0.45, p);
    });
    ev.on('glassBreak', (e) => this.live()?.glassBreak(e));
    ev.on('partDetached', (e) => this.queuePart(e));
    ev.on('gearShift', (e) => {
      if (this.live()) this.engine?.onGearShift(e.up, e.gear);
    });
    ev.on('propHit', (e) => this.live()?.propHit(e));
    ev.on('parkedCarHit', (e) => this.live()?.parkedCarHit(e));
    ev.on('npcHit', (e) => this.live()?.npcHit(e));
    ev.on('npcStartled', (e) => {
      this.live()?.npcStartled(e);
      // C04: a panic of many people swells the crowd scream bed
      if (e.scream && e.count > 6) this.crowdBed?.panic(this.ctx.engine.camera.position.distanceTo(e.position), e.count);
    });
    // C08 reactions: the cabin scream bed (panic formants + up to 4 vocal voices), a car door forced open, seat rockets
    ev.on('reactions.scream', (e) => {
      this.screamLvl = e.level;
      this.screamPos.copy(e.position);
      this.screamFresh = 0.6;
    });
    ev.on('reactions.bail', (e) => this.live()?.doorBurst(e.position));
    ev.on('boarding.sound', (e) => this.live()?.boarding(e.kind, e.position)); // FR-0004
    ev.on('reactions.eject', (e) => this.live()?.seatRocket(e.position, e.player ? 1 : 0.8));
    ev.on('crowds2.cheer', (e) => this.crowdBed?.cheer(this.ctx.engine.camera.position.distanceTo(e.position), e.count, e.seconds));
    // C03 ragdolls: thuds (6/s, near ones first) + an "oof" now and then; screams in flight (4/s, nearest first)
    ev.on('ragdollImpact', (e) => this.onRagdollImpact(e.position, e.speed, e.material));
    ev.on('ragdollScream', (e) => this.onRagdollScream(e.position));
    // C07 skydive: the canopy's snap (deploy → line stretch → inflation), the cut-away flap, the wingsuit's crack open,
    // a close pass whoosh
    ev.on('skydive.phase', (e) => {
      const s = this.live();
      if (!s) return;
      const mine = e.who !== 'formation';
      if (e.phase === 'chute') s.canopySnap(e.position, mine ? 1 : 0.6);
      else if (e.phase === 'cut' || e.phase === 'wingsuit') s.canopyFlap(e.position, e.phase === 'cut' ? 1 : 0.6);
    });
    ev.on('skydive.pass', (e) => this.live()?.rollWhoosh(e.position));
    // H10 beam struggle: the lock (formant burst), the shock pulses (ki pound), crackle (zaps), overflow arcs, the result
    ev.on('heroStruggle.sound', (e) => {
      const s = this.live();
      if (!s) return;
      const p = e.position;
      const k = e.power;
      switch (e.kind) {
        case 'lock':
          this.lastBlast.set(p.x, p.y, p.z, performance.now());
          s.formBurst(p, 0.8, false);
          break;
        case 'pulse':
          s.kiPound(p, 0.3 + 0.6 * k);
          break;
        case 'crackle':
          s.zap(p, 0.5 + 0.5 * k, 40, 600);
          break;
        case 'arc':
          s.novaRelease(p, 0.4 + 0.4 * k);
          break;
        case 'win':
        case 'lose':
          this.lastBlast.set(p.x, p.y, p.z, performance.now());
          s.bigBoom(p, e.kind === 'win' ? 45 : 30, 'blast');
          s.bigHit(0.8);
          break;
        case 'mutual':
          this.lastBlast.set(p.x, p.y, p.z, performance.now());
          s.bigBoom(p, 120, 'blast');
          s.bigHit(1);
          break;
        case 'finImpact':
          this.lastBlast.set(p.x, p.y, p.z, performance.now());
          s.bigBoom(p, 30 + 50 * k, 'blast');
          s.bigHit(k);
          break;
        case 'whoosh':
          s.heroCrack(p, k);
          break;
      }
    });
    // H09 the rival Vantor: the hero's recipes −3 semitones (TAPE.shift = 2^(−3/12) for the voices built right here)
    ev.on('rival.sound', (e) => {
      const s = this.live();
      if (!s) return;
      TAPE.shift = 0.8409;
      try {
        const p = e.position;
        const k = e.power;
        switch (e.kind) {
          case 'punch':
          case 'kick':
            s.heroPunch(p, k, e.kind === 'kick');
            break;
          case 'combo':
            s.comboHit(p, 8, k, true);
            break;
          case 'blast':
            s.kiBlast(p);
            break;
          case 'beam':
            s.novaRelease(p, k);
            break;
          case 'blink':
            s.heroBlink(p);
            break;
          case 'crack':
            s.heroCrack(p, k);
            break;
          case 'smash':
            s.heavyCrash(p, Math.min(1, 0.4 + k));
            break;
          case 'formStart':
            s.formStart(p, k);
            break;
          case 'formBurst':
            this.lastBlast.set(p.x, p.y, p.z, performance.now());
            s.formBurst(p, k, false);
            break;
          case 'land':
            s.heroLand(p, 60 + 300 * k);
            break;
          case 'boom':
            s.sonicBoom(p, k);
            break;
        }
      } finally {
        TAPE.shift = 1;
      }
    });
    // H05 ki strings (centred: your power); the snap cracks when the string reaches home (~0.3 s after the impact)
    ev.on('heroAction', (e) => {
      const s = this.live();
      if (!s) return;
      if (e.kind === 'puppet') s.kiString('take', 0.8);
      else if (e.kind === 'puppetHit') s.kiString('snap', 0.85, 0.3);
      else if (e.kind === 'puppetLost') s.kiString('lost', 0.6);
      // H01 the ki hero: punches, take-off cracks, smashes, bursts, blinks, ki flares
      else if (e.kind === 'jab' || e.kind === 'kick') s.heroPunch(e.position, e.power ?? 0.6, e.kind === 'kick');
      else if (e.kind === 'takeoff' || e.kind === 'dash') s.heroCrack(e.position, e.power ?? 1);
      else if (e.kind === 'smash') s.heavyCrash(e.position, Math.min(1, 0.4 + (e.power ?? 0.5)));
      else if (e.kind === 'burst') s.bang(e.position, 10);
      else if (e.kind === 'slam') s.slam(e.position, 1.1, true);
      else if (e.kind === 'blink') s.heroBlink(e.position);
      // H08: the dodge zip, the super-speed launch crack, a stored barrage blow (soft) and all of them landing at once
      else if (e.kind === 'dodge') s.heroBlink(e.position);
      else if (e.kind === 'speedDash') s.heroCrack(e.position, 0.9 + 0.4 * (e.power ?? 0.3));
      else if (e.kind === 'barrage') s.comboHit(e.position, e.n ?? 1, 0.35, false);
      else if (e.kind === 'barrageHit') {
        this.lastBlast.set(e.position.x, e.position.y, e.position.z, performance.now());
        s.comboHit(e.position, 12, 1, true);
        s.bang(e.position, 4 + 2 * (e.n ?? 1));
      }
      else if (e.kind === 'aura') s.kiString('take', 0.5 + 0.4 * (e.power ?? 0.5));
      // H02: ki blasts, the Nova Beam, the ground pound (their legacy booms are this sound: stamped like F01 blasts)
      else if (e.kind === 'blast') s.kiBlast(e.position);
      else if (e.kind === 'blastHit') {
        this.lastBlast.set(e.position.x, e.position.y, e.position.z, performance.now());
        this.later(e.position, (p) => this.sfx?.bang(p, 3));
      } else if (e.kind === 'beam') s.novaRelease(e.position, e.power ?? 1);
      else if (e.kind === 'beamHit') {
        this.lastBlast.set(e.position.x, e.position.y, e.position.z, performance.now());
        const now = this.ac?.currentTime ?? 0;
        if (now - this.beamHitAt > 0.45) {
          this.beamHitAt = now;
          this.later(e.position, (p) => this.sfx?.bang(p, 4 + 8 * (e.power ?? 0.5)));
        }
      } else if (e.kind === 'pound') {
        this.lastBlast.set(e.position.x, e.position.y, e.position.z, performance.now());
        this.later(e.position, (p) => this.sfx?.kiPound(p, 0.4 + (e.power ?? 0.4)));
      }
      // H03 rush combos: escalating hits, the launch, the hammer-fist boom, the Storm Rush roll
      else if (e.kind === 'combo') s.comboHit(e.position, e.n ?? 1, e.power ?? 0.6, false);
      else if (e.kind === 'uppercut') {
        s.comboHit(e.position, e.n ?? 4, 1, true);
        s.heroCrack(e.position, 0.6);
      } else if (e.kind === 'hammer') s.heroCrack(e.position, 0.9);
      else if (e.kind === 'hammerHit') {
        this.lastBlast.set(e.position.x, e.position.y, e.position.z, performance.now());
        this.later(e.position, (p) => this.sfx?.comboHammer(p, e.power ?? 1));
      } else if (e.kind === 'rush') s.kiString('take', 0.9);
      else if (e.kind === 'rushHit') {
        const now = this.ac?.currentTime ?? 0;
        if (now - this.rushTickAt > 0.035) {
          this.rushTickAt = now;
          s.rushTick(e.position, e.power ?? 0.5);
        }
      } else if (e.kind === 'rushEnd') {
        s.comboHit(e.position, 12, 1, true);
        s.heroCrack(e.position, 1.1);
      } else if (e.kind === 'comboLunge') s.heroCrack(e.position, 0.35 + 0.4 * (e.power ?? 0.5));
      else if (e.kind === 'comboBlink') s.heroBlink(e.position);
      // H04 forms: the breath before, the shout + burst (its legacy boom is this sound: stamped), the power-down sigh
      else if (e.kind === 'formStart') s.formStart(e.position, e.power ?? 0.5);
      else if (e.kind === 'formBurst') {
        this.lastBlast.set(e.position.x, e.position.y, e.position.z, performance.now());
        s.formBurst(e.position, e.power ?? 0.5, (e.n ?? 1) > 0);
      } else if (e.kind === 'powerDown') s.powerDown(e.position, e.power ?? 0.5);
      // H05: catching / throwing / riding / tearing planes apart
      else if (e.kind === 'grab') {
        s.heroPunch(e.position, 1, true);
        s.kiString('take', 0.7);
        this.later(e.position, (p) => this.sfx?.heavyCrash(p, 0.45));
      } else if (e.kind === 'throw') {
        s.heroCrack(e.position, 1);
        s.kiString('snap', 0.6);
      } else if (e.kind === 'drag') s.heroCrack(e.position, 0.8);
      else if (e.kind === 'ride') s.slam(e.position, 0.5, false);
      else if (e.kind === 'enginePunch') {
        s.heroPunch(e.position, 1, true);
        this.later(e.position, (p) => this.sfx?.bang(p, Math.max(6, (e.size ?? 2) * 4)));
      } else if (e.kind === 'wingBreak' || e.kind === 'snap') {
        s.heroPunch(e.position, 1, false);
        this.later(e.position, (p) => this.sfx?.heavyCrash(p, 1));
      } else if (e.kind === 'punchThrough') {
        s.heroPunch(e.position, 1, true);
        this.later(e.position, (p) => this.sfx?.heavyCrash(p, 0.9));
      }
      // H06 inside planes: the window punched in, punches inside, the hull bursting, the roof, the wing, the yoke, the blink
      else if (e.kind === 'board') {
        s.heroPunch(e.position, 1, false);
        this.later(e.position, (p) => this.sfx?.decompress(p, 0.4));
      } else if (e.kind === 'cabinPunch') {
        if ((e.n ?? 0) > 0) s.heroPunch(e.position, e.power ?? 0.8, (e.power ?? 0) > 0.95);
        else s.heroCrack(e.position, 0.2);
      } else if (e.kind === 'smashOut') {
        s.heroPunch(e.position, 1, true);
        this.later(e.position, (p) => {
          this.sfx?.decompress(p, 1.1);
          this.sfx?.tear(p, 0.8);
        });
      } else if (e.kind === 'burstUp') {
        this.lastBlast.set(e.position.x, e.position.y, e.position.z, performance.now());
        s.heroCrack(e.position, 1.2);
        this.later(e.position, (p) => {
          this.sfx?.heavyCrash(p, 1);
          this.sfx?.decompress(p, 0.8);
        });
      } else if (e.kind === 'ripWing') {
        if ((e.n ?? 0) === 0) this.later(e.position, (p) => this.sfx?.decompress(p, 0.7));
        else this.later(e.position, (p) => this.sfx?.tear(p, 1));
      } else if (e.kind === 'nosedive') s.heroCrack(e.position, 0.5);
      else if (e.kind === 'blinkOut') s.heroBlink(e.position);
      else if (e.kind === 'bowl') {
        if ((e.n ?? 1) > 0) this.later(e.position, (p) => this.sfx?.heavyCrash(p, Math.min(1, 0.35 + 0.08 * (e.n ?? 1))));
        else this.later(e.position, (p) => this.sfx?.tear(p, 1));
      } else if (e.kind === 'rescue') s.kiString('take', (e.n ?? 0) > 0 ? 0.5 : 0.8);
      // H05 slice D: ships (size = hull length m; shipSmash size 1 = on the sea)
      else if (e.kind === 'shipGrab') {
        const sz = Math.min(1, Math.max(0, (e.size ?? 100) / 400));
        s.heroPunch(e.position, 1, true);
        s.kiString('take', 0.9);
        this.later(e.position, (p) => {
          this.sfx?.structCrack(p, 'metal', sz, 0.8, 30 + 60 * sz, 5000);
          this.sfx?.waterRoar(p, 0.4 + 0.5 * sz);
        });
      } else if (e.kind === 'shipThrow') {
        s.heroCrack(e.position, 1);
        s.kiString('snap', 0.7);
      } else if (e.kind === 'shipSnap') {
        const sz = Math.min(1, Math.max(0.3, (e.size ?? 150) / 400));
        this.later(e.position, (p) => {
          this.sfx?.structCrack(p, 'metal', sz, 1.1, 40, 7000);
          this.sfx?.tear(p, 1);
        });
      } else if (e.kind === 'shipSmash') {
        this.later(
          e.position,
          (p) => {
            if (e.size === 1) this.sfx?.waterRoar(p, 1);
            else this.sfx?.heavyCrash(p, 1);
            this.sfx?.subRumble(p, 3, 0.9, 80, 9000);
          },
          9000,
        );
      }
      // H07 Sky Orb: the gather's first breath, the throw, a fizzle; the burst = the light at once (heroOrb.flash) + a
      // long ground rumble arriving with the sound (F01's huge boom comes from the blast event)
      else if (e.kind === 'orb') {
        s.kiString('take', 0.9);
        s.heroCrack(e.position, 0.45);
      } else if (e.kind === 'orbThrow') {
        s.heroCrack(e.position, 1.2);
        s.novaRelease(e.position, 1);
      } else if (e.kind === 'orbFizzle') s.kiString('lost', 0.7);
      else if (e.kind === 'orbBlast') {
        const cam = this.ctx.engine.camera.position;
        const d = cam.distanceTo(e.position);
        this.heroOrb?.flash(Math.min(1, 1.3 / (1 + d / 900)));
        const dome = e.size ?? 180;
        this.later(
          e.position,
          (p) => {
            this.sfx?.subRumble(p, 7, 1, 120 + dome, 30000);
            this.sfx?.meteorBoom(p, 1.1);
            if (e.n === 1) this.sfx?.waterRoar(p, 1);
          },
          30000,
        );
      }
    });
    ev.on('heroBoom', (e) => this.live()?.sonicBoom(e.position, Math.min(1.3, e.speed / 343)));
    ev.on('heroLand', (e) => {
      if (e.speed > 40) this.later(e.position, (p) => this.sfx?.heroLand(p, e.speed));
      else if (e.speed > 6) this.live()?.slam(e.position, Math.min(1, e.speed / 30), false);
    });
    ev.on('settingsChanged', () => this.applyMix());
    ev.on('qualityChanged', ({ level }) => {
      if (this.pool) this.pool.cap = this.voiceCap(level);
    });

    // ── part 2: planes ──
    ev.on('engineExplode', (e) => this.later(e.position, (p) => this.sfx?.bang(p, e.radius)));
    ev.on('planeExplosion', (e) => {
      this.explosionT = this.ac?.currentTime ?? -100;
      this.later(e.position, (p) => this.sfx?.bigBoom(p, e.radius, e.kind));
    });
    ev.on('planeBreak', (e) => this.later(e.position, (p) => this.sfx?.tear(p, e.intensity)));
    ev.on('planeImpact', (e) => this.onPlaneImpact(e));
    ev.on('touchdown', (e) => this.live()?.touchdown(e.position, e.verticalSpeed, e.hard));
    ev.on('gearCollapse', (e) => this.live()?.strutSnap(e.position));
    ev.on('stallWarning', (e) => this.plane?.stallWarning(e.on));
    ev.on('masterCaution', (e) => {
      if (this.live()) this.plane?.masterCaution(e.level);
    });
    ev.on('outOfMap', (e) => this.plane?.outOfMap(e.state));
    ev.on('modeChanged', () => {
      this.veh?.hornOff();
      this.plane?.reset();
    });
    ev.on('planeSpawned', () => this.plane?.reset());

    // ── part 3 ──
    ev.on('originShift', ({ delta }) => this.onOriginShift(delta.x, delta.z));
    ev.on('lightning', (e) => this.later(e.position, (p, d) => this.sfx?.thunder(p, e.intensity, d), CONFIG.audio.farMaxDistance * 1.5));
    // T4 hook (F05): lightning outcomes — the struck car's alarm, the ball-lightning pop (F11 may take them over)
    ev.on('lightning.sfx', (e) => {
      if (e.kind === 'alarm') this.later(e.position, (p) => this.live()?.alarm(p));
      else if (e.kind === 'zap') {
        this.later(e.position, (p) => {
          const s = this.live();
          if (s) for (let k = 0; k < 4; k++) s.pop(s.now + k * 0.03 + Math.random() * 0.03, e.radius * (0.45 + Math.random() * 0.55), p);
        });
      } else this.later(e.position, (p) => this.sfx?.bang(p, e.radius));
    });
    // T5 hook (S07): fireworks over a burning fireworks factory — burst booms and crackle pops (distance-delayed)
    ev.on('chain.sfx', (e) => {
      if (e.kind === 'burst') this.later(e.position, (p) => this.sfx?.bang(p, e.size), CONFIG.audio.farMaxDistance * 1.2);
      // S07-b: a chain site unzipping out of reach: low booms arriving long after the flashes on the horizon
      else if (e.kind === 'far') this.later(e.position, (p) => this.sfx?.bigBoom(p, e.size, 'secondary'), CONFIG.audio.farMaxDistance * 2);
      else
        this.later(e.position, (p) => {
          const s = this.live();
          if (s) for (let k = 0; k < 7; k++) s.pop(s.now + 0.4 + k * 0.05 + Math.random() * 0.07, e.size * (0.25 + Math.random() * 0.4), p);
        });
    });
    // T4 hook (F04): meteors — the incoming roar and the sonic boom (distance-delayed), the airburst bang
    ev.on('meteors.sfx', (e) => {
      if (e.kind === 'roar') this.live()?.meteorRoar(e.seconds, e.gain, e.big);
      else if (e.kind === 'boom') this.later(e.position, (p) => this.live()?.meteorBoom(p, e.gain), CONFIG.audio.farMaxDistance * 1.5);
      else this.later(e.position, (p) => this.sfx?.bigBoom(p, e.radius, 'secondary'), CONFIG.audio.farMaxDistance * 1.5);
    });
    // T4 hook (S01): wonders — a megastructure groaning, a section cracking off, a km-scale piece landing (distance-delayed)
    ev.on('wonders.sfx', (e) => {
      const far = CONFIG.audio.farMaxDistance * 2.5;
      if (e.kind === 'groan') this.later(e.position, (p, d) => this.sfx?.thunder(p, Math.min(1.4, 0.55 + e.size / 2500), d), far);
      else this.later(e.position, (p) => this.sfx?.bigBoom(p, Math.min(e.kind === 'land' ? 90 : 60, 22 + e.size * (e.kind === 'land' ? 0.12 : 0.05)), 'secondary'), far);
    });
    // T4 hook (B23): the neon realm's built-in beat until F14's music (a soft synth kick, an offbeat tick), the bass
    // drop's sub sweep, the ring fly-through chime. Plain oscillators on the ambience bus, nothing baked.
    ev.on('neon.sfx', (e) => {
      const ac = this.ac;
      const bus = this.mixer?.buses.ambience.input;
      if (!ac || !bus || ac.state !== 'running') return;
      const t = ac.currentTime + 0.01;
      const tone = (type: OscillatorType, f0: number, f1: number, dur: number, peak: number, at = t) => {
        const o = ac.createOscillator();
        const g = ac.createGain();
        o.type = type;
        o.frequency.setValueAtTime(f0, at);
        o.frequency.exponentialRampToValueAtTime(Math.max(20, f1), at + dur * 0.6);
        g.gain.setValueAtTime(0.0001, at);
        g.gain.exponentialRampToValueAtTime(Math.max(0.0002, peak * e.gain), at + 0.008);
        g.gain.exponentialRampToValueAtTime(0.0001, at + dur);
        o.connect(g).connect(bus);
        o.start(at);
        o.stop(at + dur + 0.05);
      };
      if (e.kind === 'kick') tone('sine', 120, 44, 0.32, 0.55);
      else if (e.kind === 'tick') tone('square', 5200, 4100, 0.05, 0.035);
      else if (e.kind === 'drop') {
        tone('sawtooth', 180, 28, 1.4, 0.35);
        tone('sine', 70, 24, 1.8, 0.8);
      } else if (e.kind === 'chime') {
        tone('triangle', 880, 880, 0.5, 0.3);
        tone('triangle', 1320, 1320, 0.7, 0.25, t + 0.09);
      }
    });
    // T4 hook (B17): bone wastes — a rib rings like a deep bell (pitch by its length, inharmonic partials, distance-
    // delayed and faded), a bone cracks, a skeleton groans as its spine gives way
    ev.on('bones.sfx', (e) => {
      if (e.kind === 'groan') return this.later(e.position, (p, d) => this.sfx?.thunder(p, 0.9, d), CONFIG.audio.farMaxDistance * 2);
      if (e.kind === 'crack') return this.later(e.position, (p) => this.live()?.bang(p, 4 + 6 * e.gain), CONFIG.audio.farMaxDistance);
      this.later(e.position, (_p, d) => {
        const ac = this.ac;
        const bus = this.mixer?.buses.ambience.input;
        if (!ac || !bus) return;
        const g0 = e.gain * Math.max(0, 1 - d / 3500) * 0.5;
        if (g0 < 0.01) return;
        const t = ac.currentTime + 0.01;
        for (const [ratio, amp, dur] of [[1, 1, 5.5], [2.76, 0.45, 2.6], [5.4, 0.2, 1.2], [8.9, 0.08, 0.35]] as const) {
          const o = ac.createOscillator();
          const g = ac.createGain();
          o.type = 'sine';
          o.frequency.setValueAtTime(e.freq * ratio, t);
          g.gain.setValueAtTime(0.0001, t);
          g.gain.exponentialRampToValueAtTime(Math.max(0.0002, g0 * amp), t + 0.012);
          g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
          o.connect(g).connect(bus);
          o.start(t);
          o.stop(t + dur + 0.05);
        }
      }, 3500);
    });
    // T6 hook (D02): destructible cities — a rolling rumble as a tower starts down, a debris thud per crushed floor,
    // a layered boom when it hits the ground (distance-delayed; F11 may take them over)
    ev.on('citydamage.collapse', (e) => {
      this.later(e.position, (p, d) => this.sfx?.thunder(p, Math.min(1.2, 0.35 + e.height / 120), d), CONFIG.audio.farMaxDistance * 1.5);
      this.cineCreaks?.onTowerGroan(e.position, e.height); // F11 slice 4: it groans as it goes
    });
    ev.on('citydamage.crush', (e) => this.later(e.position, (p) => this.live()?.bang(p, Math.min(12, 3 + e.size * 0.25))));
    ev.on('citydamage.down', (e) => this.later(e.position, (p) => this.sfx?.bigBoom(p, Math.min(60, 12 + e.height * 0.4), 'secondary'), CONFIG.audio.farMaxDistance * 1.5));
    // T6 hook (D03): structural collapse (chimneys, columns, trees, bridges; buildings are voiced by D02 above): a
    // groaning rumble as a big block starts to tip, a thud when it drops onto its stump, a layered boom when it lands,
    // a double crack when a giant's tip breaks the sound barrier
    ev.on('collapse.fall', (e) => {
      if (e.kind !== 'building' && e.height >= 20) this.later(e.position, (p, d) => this.sfx?.thunder(p, Math.min(1.2, 0.3 + e.height / 160), d), CONFIG.audio.farMaxDistance * 1.5);
    });
    ev.on('collapse.impact', (e) => {
      if (e.kind === 'building') return;
      if (e.kind === 'stump') this.later(e.position, (p) => this.live()?.bang(p, Math.min(12, 3 + e.size)));
      else this.later(e.position, (p) => this.sfx?.bigBoom(p, Math.min(80, 10 + e.size * 0.35), 'secondary'), CONFIG.audio.farMaxDistance * 1.5);
    });
    ev.on('collapse.boom', (e) => this.later(e.position, (p) => this.live()?.meteorBoom(p, 1), CONFIG.audio.farMaxDistance * 2));
    ev.on('turbo', (e) => {
      this.turboEvt = e.on;
      const s = this.live();
      const v = this.ctx.vehicle;
      if (s && e.on && v.active) s.turboWhoosh(v.state.position);
      else if (s && !e.on && v.active && this.ctx.vehicle.build) s.blowoff(v.state.position, 0.45, false);
    });
    ev.on('stunt', (e) => this.onStunt(e));

    // ── part 4 · F11 slice 1 (T5 ask, R04): horn waves down stuck queues, distant pileup crunches (delayed by distance)
    ev.on('traffic.honk', (e) => {
      if (this.live()) this.cineTraffic?.honk(e.position, e.count);
    });
    ev.on('traffic.crash', (e) => {
      if (this.live()) this.cineTraffic?.crash(e.position, e.size);
    });
    // ── part 4 · F11 slice 2 (T7 ask, X01): every weapon through the mixer; X01's fallback synth is switched off
    ev.on('weaponFired', (e) => {
      if (this.live()) this.cineWeapons?.fired(e);
    });
    ev.on('weaponHit', (e) => {
      if (this.live()) this.cineWeapons?.hit(e);
    });
    ev.on('weaponClick', (e) => {
      if (this.live()) this.cineWeapons?.click(e.kind);
    });
    // ── part 4 · F11 slice 3 (T4 ask, F06): the chaos level's sound (air-raid sirens at Apocalypse, alert + stinger on
    // entry, the all-clear), responders racing to chaos events
    ev.on('chaos.level', (e) => this.cineSirens?.onLevel(e.level, this.state === 'driving' && !!this.live()));
    ev.on('chaosEvent', (e) => {
      if (this.live()) this.cineSirens?.onChaosEvent(e.position, e.level);
    });
    // ── part 4 · F11 slice 4 (T3 ask, W04): giants crack, groan, roar through the sky and land rolling along the trunk;
    // D03 topples and D02 towers get the same groans and landings (each sound waits for its own wavefront)
    // ── part 4 · C06 creatures: Strider footfalls (sub thump + stone grain), groans, whale blows
    ev.on('creatures.step', (e) => {
      if (!this.live()) return;
      const k = e.strength;
      this.later(e.position, (p) => {
        this.sfx?.subRumble(p, 1.3, 0.75 * k, 140, 6000);
        this.sfx?.structImpact(p, e.water ? 'soft' : 'stone', 0.45 * k, 0.55 * k, 90, 4000, false);
      }, 6000);
    });
    // ── part 4 · Y05 kaiju: Brinehorn's footfalls = a deep sub thud + a stone crunch (water: a heavy slosh), heard late
    // ── T8-N01 Atlas form: giant footfalls, punches, the growth, the suplex (heard late like the kaiju's)
    ev.on('heroAtlas', (e) => {
      const s = this.live();
      if (!s) return;
      const k = e.k;
      switch (e.kind) {
        case 'step':
        case 'hop':
          this.later(e.position, (p) => {
            s.subRumble(p, 1.2 + 0.2 * k, Math.min(1, 0.6 * k), 160, 6500);
            s.structImpact(p, 'stone', Math.min(1, 0.45 * k), Math.min(1, 0.55 * k), 100, 4500, false);
          }, 6500);
          break;
        case 'stomp':
        case 'slam':
          this.later(e.position, (p) => {
            s.bigBoom(p, 40 * k, 'impact');
            s.subRumble(p, 2.4, 1, 220, 9000);
          }, 9000);
          break;
        case 'punch':
          s.heroPunch(e.position, 1, false);
          this.later(e.position, (p) => s.structImpact(p, 'stone', 0.9, 0.85, 120, 5000, true), 5000);
          break;
        case 'cone':
        case 'clap':
          s.sonicBoom(e.position, 0.8);
          break;
        case 'growStart':
          s.formStart(e.position, 1);
          break;
        case 'growing':
          s.subRumble(e.position, 3.2, 0.9, 200, 8000);
          break;
        case 'grown':
          s.formBurst(e.position, 1, true);
          this.later(e.position, (p) => s.bigBoom(p, 60, 'impact'), 9000);
          break;
        case 'shrink':
          s.powerDown(e.position, k);
          break;
        case 'grapple':
        case 'lock':
        case 'thrown':
          this.later(e.position, (p) => s.structImpact(p, 'stone', 0.8, 0.8, 120, 5000, true), 5000);
          break;
        case 'suplex':
        case 'throw':
          s.rollWhoosh(e.position);
          break;
        default:
          break;
      }
    });
    ev.on('kaijuStep', (e) => {
      if (!this.live()) return;
      const k = e.strength;
      this.later(e.position, (p) => {
        this.sfx?.subRumble(p, 1.6, 0.85 * k, 180, 7000);
        this.sfx?.structImpact(p, e.water ? 'soft' : 'stone', 0.6 * k, 0.7 * k, 110, 5000, false);
      }, 7000);
    });
    ev.on('creatures.groan', (e) => {
      if (this.live()) this.later(e.position, (p) => this.sfx?.structCrack(p, 'wood', 0.4 + 0.6 * e.size, 0.45 + 0.4 * e.size, 160, 7000), 7000);
    });
    ev.on('creatures.whale', (e) => {
      if (e.what === 'blow' && this.live()) this.later(e.position, (p) => this.sfx?.steamHiss(p, 4), 900);
    });
    ev.on('giantFall', (e) => this.cineCreaks?.onGiantFall(e));
    ev.on('giantImpact', (e) => this.cineCreaks?.onGiantImpact(e));
    ev.on('collapse.fall', (e) => this.cineCreaks?.onCollapseFall(e));
    ev.on('collapse.impact', (e) => this.cineCreaks?.onCollapseImpact(e));
    ev.on('collapse.boom', (e) => this.cineCreaks?.onCollapseBoom(e));
    // T7 hook (SH03-b): F11 voices the ships' deaths (SH03's SinkSound stays quiet for these while cineCreaks runs): the
    // girder groans at the joint, a break = steel cracking + tearing + the sea rushing into the gap + the sub rumble
    // (the second snap of a tanker a bit smaller), a hull going under = its air roaring out over a rumble
    ev.on('shipGroan', (e) => this.cineCreaks?.onShipGroan(e.position, e.intensity, e.length));
    ev.on('shipBreak', (e) => {
      const sz = Math.min(1, Math.max(0.25, (e.length || 150) / 300)) * (e.nth > 1 ? 0.8 : 1);
      this.later(e.position, (p) => {
        this.sfx?.structCrack(p, 'metal', sz, 1.1, 40 + 60 * sz, 9000);
        this.sfx?.tear(p, 1);
        this.sfx?.waterRoar(p, 0.5 + 0.5 * sz);
        this.sfx?.subRumble(p, 2 + 4 * sz, 0.6 + 0.4 * sz, 60 + 100 * sz, 9000);
      }, 9000);
    });
    ev.on('shipSink', (e) => {
      const sz = Math.min(1, Math.max(0.1, (e.size || 50) / 300));
      this.later(e.position, (p) => {
        this.sfx?.waterRoar(p, 0.3 + 0.7 * sz);
        if (sz > 0.25) this.sfx?.subRumble(p, 1.5 + 4 * sz, 0.5 + 0.4 * sz, 50 + 100 * sz, 8000);
      }, 8000);
    });
    // ── part 4 · F11 slice 5 (T7 ask, SH02): hulls boom, ring and grind (heard late), horns echo off cliffs / the city,
    // crowds turn to your horn, the engine room answers your telegraph (bell, air start, spool, wind-down, cavitation)
    ev.on('shipImpact', (e) => {
      if (this.live()) this.cineShips?.onImpact(e);
    });
    ev.on('ships.horn', (e) => {
      if (this.live()) this.cineShips?.onHorn(e.id, e.position, e.long, e.count ?? 1);
    });
    ev.on('shipHorn', (e) => {
      if (this.live() && e.on) this.cineShips?.onPlayerHorn(e.position, e.size);
    });
    ev.on('shipTelegraph', (e) => {
      if (this.live()) this.cineShips?.onTelegraph(e.shipId, e.order);
    });
    // ── part 4 · F11 slice 6 (T6 ask, D05): the fire's voice (D05's own fallback stays quiet while cineFire runs)
    ev.on('wildfire.cluster', (e) => {
      if (this.live()) this.cineFire?.onCluster(e);
    });
    ev.on('wildfire.whirl', (e) => {
      if (this.live()) this.cineFire?.onWhirl(e);
    });
    ev.on('wildfire.ignite', (e) => {
      // T2 hook (FR-0034): in a film take every fire start has its ignition cue on its own frame (filmCue); this
      // whoomp (suck-in first, the front 0.2-0.45 s + d / 343 later) would be a second, late one
      if (this.film && !this.film.finished) return;
      if (this.live() && this.state === 'driving') this.cineFire?.onIgnite(e);
    });
    // ── F11 · thin ice (T6 ask, T6-N05): booms / pings come through thinice/sound.ts (hook) while cineIce.active
    ev.on('thinice.break', (e) => {
      if (this.live()) this.cineIce?.onBreak(e);
    });
    ev.on('thinice.through', (e) => {
      if (this.live()) this.cineIce?.onThrough(e);
    });
    registerCineSound();

    // Any trusted gesture creates / resumes the context (iOS needs touchend/click; Chrome accepts pointerdown/keydown).
    const onGesture = () => this.onGesture();
    for (const t of ['pointerdown', 'pointerup', 'touchend', 'click', 'keydown'] as const) {
      window.addEventListener(t, onGesture, { capture: true, passive: true });
    }
    document.addEventListener('visibilitychange', () => this.onVisibility());
    if (this.ctx.debug) this.installDebug();
  }

  // ─────────────────────────────── lifecycle ───────────────────────────────
  unlock(): void {
    if (!this.ac) {
      const ua = (navigator as Navigator & { userActivation?: { isActive: boolean; hasBeenActive: boolean } }).userActivation;
      // No gesture yet (e.g. ?autostart): creating now would only produce a blocked context + console warning.
      if (ua && !ua.isActive && !ua.hasBeenActive) return;
      this.create();
    }
    this.resume();
  }

  private onGesture(): void {
    if (this.film) return; // Z13: a film take owns the (offline) context
    if (!this.ac) this.create();
    this.resume();
  }

  private resume(): void {
    const ac = this.ac;
    if (!ac || document.hidden) return;
    if (ac.state !== 'running') {
      this.resuming = true;
      this.hiddenSuspended = false;
      ac.resume()
        .catch(() => {})
        .finally(() => {
          this.resuming = false;
        });
    }
  }

  private voiceCap(level: QualityLevel): number {
    return CONFIG.audio.maxVoices[level] ?? 22;
  }

  private create(given?: AudioContext): void {
    if (this.ac || this.failed) return;
    if (given) this.ac = given; // Z13: the film's OfflineAudioContext
    else {
      const AC: typeof AudioContext | undefined = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!AC) {
        this.failed = true;
        return;
      }
      try {
        this.ac = new AC({ latencyHint: 'interactive' });
      } catch {
        try {
          this.ac = new AC();
        } catch (err) {
          console.warn('[audio] AudioContext unavailable', err);
          this.failed = true;
          return;
        }
      }
    }
    const ac = this.ac;
    ac.onstatechange = () => {
      this.unlocked = ac.state === 'running';
    };
    this.unlocked = ac.state === 'running';
    try {
      this.mixer = new Mixer(ac, this.ctx.debug);
      this.pool = new VoicePool(ac);
      this.pool.cap = this.voiceCap(this.ctx.quality.level);
      this.sfx = new Sfx(ac, this.mixer, this.pool, this.listener, this.bank);
      this.baker = new Baker();
      this.engine = new EngineSound(ac, this.mixer, this.sfx, this.listener, this.bank, this.baker);
      this.veh = new VehicleSounds(ac, this.mixer, this.sfx, this.listener, this.bank);
      this.amb = new Ambience(ac, this.mixer, this.sfx, this.listener, this.bank);
      this.concert = new ConcertSound(ac, this.mixer, this.listener, this.bank);
      this.plane = new PlaneSounds(ac, this.mixer, this.sfx, this.listener, this.bank);
      this.heroWind = new HeroWind(ac, this.mixer, this.bank);
      this.skyWind = new HeroWind(ac, this.mixer, this.bank);
      this.galeWind = new HeroWind(ac, this.mixer, this.bank);
      this.crowdBed = new CrowdBed(ac, this.mixer, this.bank);
      this.heroBeam = new HeroBeamSound(ac, this.mixer, this.bank);
      this.heroForm = new HeroFormSound(ac, this.mixer, this.bank);
      this.heroOrb = new HeroOrbSound(ac, this.mixer, this.bank);
      this.weather = new WeatherSounds(ac, this.mixer, this.sfx, this.bank);
      this.cineTraffic = new TrafficSounds(this.ctx, this.sfx, this.listener);
      this.cineWeapons = new WeaponSounds(this.ctx, ac, this.mixer, this.sfx, this.listener, this.bank);
      this.cineSirens = new SirenSounds(this.ctx, ac, this.sfx, this.listener, this.bank);
      this.cineCreaks = new CreakSounds(this.ctx, ac, this.sfx, this.listener, this.bank);
      this.cineShips = new ShipSounds(this.ctx, ac, this.sfx, this.listener, this.bank);
      this.cineFire = new FireSounds(this.ctx, ac, this.sfx, this.listener, this.bank);
      this.cineIce = new IceSounds(this.ctx, this.sfx, this.listener);
      this.cineFireworks = new FireworkSounds(this.ctx, this.sfx, this.listener);
      this.cineCircus = new CircusSounds(this.ctx, ac, this.sfx, this.listener);
      this.cineParade = new ParadeSounds(this.ctx, ac, this.sfx, this.listener);
      this.cineFestival = new FestivalSounds(this.ctx, ac, this.sfx, this.listener);
      this.cineBassquake = new BassquakeSounds(ac, this.mixer, this.listener, this.bank, (d, n) => this.crowdBed?.panic(d, n), (d, n, s) => this.crowdBed?.cheer(d, n, s));
      this.cineExodus = new ExodusSounds(this.ctx, this.sfx, this.listener, (d, n) => this.crowdBed?.panic(d, n));
      this.cineTide = new TideSounds(ac, this.mixer, this.bank, (d, n) => this.crowdBed?.panic(d, n), (d, n, s) => this.crowdBed?.cheer(d, n, s));
      this.cineClash = new ClashSounds(ac, this.mixer, this.sfx, this.listener, this.bank, (d, n) => this.crowdBed?.panic(d, n), (d, n, s) => this.crowdBed?.cheer(d, n, s));
      this.cineGround = new GroundSounds(ac, this.mixer, this.sfx, this.bank);
      this.cineVortex = new VortexSounds(ac, this.mixer, this.sfx, this.bank);
      this.cineBulwark = new BulwarkSounds(ac, this.mixer, this.sfx, this.bank);
      this.cineSkyRecord = new SkyRecordSounds(this.sfx, this.listener);
      this.cineMix = new CineMix(this.ctx, ac, this.mixer, this.sfx, this.listener, (pos, fn, maxDist) => this.later(pos, fn, maxDist), () => this.delayed.length);
      this.music = new MusicEngine(this.ctx, ac, this.mixer, this.bank);
      this.music.onState(this.state);
      const low = this.ctx.quality.level === 'low' || this.ctx.quality.isMobile;
      // Bake order: shared noise → engine loops of the current car → everything else (worker; main-thread fallback).
      const seed = (Math.random() * 1e9) | 0;
      this.queueBakes(ac, [['white', 'white'], ['pink', 'pink'], ['brown', 'brown']], seed);
      const b = this.ctx.vehicle.build;
      this.engine.ensureBaked(b ? b.model : (this.ctx.save?.data?.garage?.current?.model ?? 'coupe'));
      this.queueBakes(ac, [['crunch0', 'crunch'], ['boom0', 'boom'], ['debris0', 'debris'], ['fire', 'fire'], ['glass0', 'glass'], ['crunch1', 'crunch'], ['ir', 'ir'], ['boom1', 'boom'], ['rain', 'rain'], ['roof', 'roof'], ['tear0', 'tear'], ['thunderFar', 'thunderFar'], ['thunderNear', 'thunderNear'], ['glass1', 'glass'], ['crunch2', 'crunch'], ['debris1', 'debris'], ['tear1', 'tear']], seed, low);
      // F11 weapons (worker bakes, a few ms each): until they land, the shots fall back to live synthesis
      this.queueBakes(ac, [['gun0', 'gunshot'], ['snap', 'snap'], ['brass0', 'brass'], ['minigun', 'minigun'], ['cannon', 'cannonShot'], ['gun1', 'gunshot'], ['brass1', 'brass'], ['gun2', 'gunshot']], seed + 101, low);
      // iOS unlock idiom: start a silent buffer inside the gesture.
      const s = ac.createBufferSource();
      s.buffer = ac.createBuffer(1, 1, Math.max(22050, ac.sampleRate));
      s.connect(ac.destination);
      s.onended = () => s.disconnect();
      s.start(0);
      this.applyMix();
    } catch (err) {
      console.warn('[audio] graph setup failed', err);
    }
  }

  /** Queue named bakes; each result lands in the shared bank as an AudioBuffer. */
  private queueBakes(ac: AudioContext, list: [string, BakeKind][], seed: number, low = false): void {
    const bk = this.baker;
    if (!bk) return;
    const bank = this.bank;
    const sr = ac.sampleRate;
    const R = CONFIG.audio.reverb;
    const keepRaw = new Set(['crunch0', 'boom0', 'fire', 'glass0', 'tear0', 'thunderNear']);
    list.forEach(([name, kind], i) => {
      const args = kind === 'ir' ? { sr, seed: seed + i, seconds: low ? R.secondsLow : R.seconds, lowDecay: R.lowDecay, highDecay: R.highDecay, taps: R.earlyTaps } : { sr, seed: seed + i * 7 + 1 };
      bk.bake(name, kind, args, (chans) => {
        const buf = toBuffer(ac, chans, sr);
        if (keepRaw.has(name)) bank.raw[name] = chans[0];
        bank.ms[name] = bk.ms[name] ?? 0;
        switch (kind) {
          case 'white': bank.white = buf; break;
          case 'pink': bank.pink = buf; break;
          case 'brown': bank.brown = buf; break;
          case 'fire': bank.fire = buf; break;
          case 'rain': bank.rain = buf; break;
          case 'roof': bank.roof = buf; break;
          case 'thunderNear': bank.thunderNear = buf; break;
          case 'thunderFar': bank.thunderFar = buf; break;
          case 'ir': bank.ir = buf; this.mixer?.setImpulse(buf); break;
          case 'boom': bank.boom.push(buf); break;
          case 'debris': bank.debris.push(buf); break;
          case 'glass': bank.glass.push(buf); break;
          case 'crunch': bank.crunch.push(buf); break;
          case 'tear': bank.tear.push(buf); break;
          case 'gunshot': bank.gunshot.push(buf); break;
          case 'cannonShot': bank.cannonShot = buf; break;
          case 'minigun': bank.minigun = buf; break;
          case 'brass': bank.brass.push(buf); break;
          case 'snap': bank.snap = buf; break;
          default: break;
        }
      });
    });
  }

  private onVisibility(): void {
    const ac = this.ac;
    if (!ac || this.film) return;
    if (document.hidden) {
      if (ac.state === 'running') {
        this.hiddenSuspended = true;
        ac.suspend().catch(() => {});
      }
    } else if (this.hiddenSuspended) {
      this.hiddenSuspended = false;
      this.resume();
    }
  }

  // ── C03 ragdolls ──
  private ragThudT = 0;
  private ragThudN = 0;
  private ragOofT = 0;
  // C08: the cabin scream bed (level, where, how fresh), its vocal voices (end times, ≤ REACT.scream.voices)
  private screamLvl = 0;
  private screamPos = new THREE.Vector3();
  private screamFresh = 0;
  private screamNext = 0;
  private screamEnds: number[] = [];

  /** C08: the formant bed follows the level; on top, single screams / eeks / whoas come faster the higher it is. */
  private cabinScream(rdt: number): void {
    this.screamFresh -= rdt;
    if (this.screamFresh <= 0 || this.screamLvl < 0.03 || this.state !== 'driving') return;
    const k = this.screamLvl;
    this.crowdBed?.scream(k);
    this.screamNext -= rdt;
    if (this.screamNext > 0) return;
    this.screamNext = 0.25 + (1 - k) * 1.1 + Math.random() * 0.35;
    const s = this.live();
    if (!s || !this.ac) return;
    const now = this.ac.currentTime;
    const E = this.screamEnds;
    for (let i = E.length - 1; i >= 0; i--) if (E[i] < now) E.splice(i, 1);
    if (E.length >= Math.max(1, REACT.scream.voices)) return;
    E.push(now + 0.8);
    const p = this.screamPos;
    const r = Math.random();
    s.vocal({ x: p.x + (Math.random() - 0.5) * 4, y: p.y, z: p.z + (Math.random() - 0.5) * 4 }, r < 0.55 ? 'scream' : r < 0.8 ? 'eek' : 'whoa', 0, 0.5 + 0.6 * k);
  }

  private ragScreamT = 0;
  private ragScreamN = 0;
  private ragScreamBest = Infinity;
  private onRagdollImpact(pos: THREE.Vector3, speed: number, material: string): void {
    const s = this.live();
    if (!s || !this.ac) return;
    const now = this.ac.currentTime;
    if (now - this.ragThudT > 1) {
      this.ragThudT = now;
      this.ragThudN = 0;
    }
    this.listener.update(this.ctx.engine.camera);
    const d = this.listener.pos.distanceTo(pos);
    // 6 per second; close ones (< 20 m) always get through up to 12
    if (this.ragThudN >= (d < 20 ? 12 : 6)) return;
    this.ragThudN++;
    s.ragdollThud(pos, speed, material);
    if (speed > 7 && d < 60 && now - this.ragOofT > 0.22 && Math.random() < 0.55) {
      this.ragOofT = now;
      _rv.set(pos.x, pos.y + 0.4, pos.z);
      s.vocal(_rv, Math.random() < 0.7 ? 'oof' : 'ah', 0.03);
    }
  }
  private onRagdollScream(pos: THREE.Vector3): void {
    const s = this.live();
    if (!s || !this.ac) return;
    const now = this.ac.currentTime;
    if (now - this.ragScreamT > 1) {
      this.ragScreamT = now;
      this.ragScreamN = 0;
      this.ragScreamBest = Infinity;
    }
    this.listener.update(this.ctx.engine.camera);
    const d = this.listener.pos.distanceTo(pos);
    if (d > 260) return;
    // 4 per second globally; once full, only a nearer scream than any this second still gets through
    if (this.ragScreamN >= 4 && d >= this.ragScreamBest) return;
    this.ragScreamN++;
    this.ragScreamBest = Math.min(this.ragScreamBest, d);
    s.vocal(pos, Math.random() < 0.75 ? 'scream' : 'whoa', 0);
  }

  /** Sfx if the context is actually running (events while suspended are dropped, not queued). */
  private hissAt = 0;

  private live(): Sfx | null {
    return this.ac && this.ac.state === 'running' ? this.sfx : null;
  }

  /** Run `fn` when the sound from `pos` reaches the camera (distance / speed of sound). */
  private later(pos: Vec3Like, fn: (pos: THREE.Vector3, dist: number) => void, maxDist: number = CONFIG.audio.farMaxDistance): void {
    const ac = this.ac;
    if (!ac || ac.state !== 'running') return;
    this.listener.update(this.ctx.engine.camera);
    const p = new THREE.Vector3(pos.x, pos.y, pos.z);
    const dist = p.distanceTo(this.listener.pos);
    if (dist > maxDist) return;
    const delay = dist / CONFIG.audio.speedOfSound;
    if (delay < 0.02) fn(p, dist);
    else if (this.delayed.length < 48) this.delayed.push({ at: ac.currentTime + delay, pos: p, dist, fn });
  }

  private onOriginShift(dx: number, dz: number): void {
    for (const d of this.delayed) {
      d.pos.x -= dx;
      d.pos.z -= dz;
    }
    for (const q of this.partQ) {
      q.position.x -= dx;
      q.position.z -= dz;
    }
    this.sfx?.shiftHeld(dx, dz);
    this.veh?.shift(dx, dz);
    this.plane?.shift(dx, dz);
    this.cineTraffic?.shift(dx, dz);
    this.cineWeapons?.shift(dx, dz);
    this.cineSirens?.shift(dx, dz);
    this.cineCreaks?.shift(dx, dz);
    this.cineShips?.shift(dx, dz);
    this.cineFire?.shift(dx, dz);
    this.cineIce?.shift(dx, dz);
    this.cineParade?.shift(dx, dz);
    this.cineFestival?.shift(dx, dz);
    this.cineExodus?.shift(dx, dz);
    this.cineCircus?.shift(dx, dz); // T1 hook (HEALTH-810): band positions follow the shift like the other cine sounds
    this.oceanT = 0;
  }

  // ─────────────────────────────── events ───────────────────────────────
  private onState(to: GameState): void {
    this.state = to;
    if (to === 'garage' || to === 'menu' || to === 'title') {
      this.stopFire();
      this.veh?.hornOff();
      this.plane?.reset();
      this.delayed.length = 0;
      this.partN = 0;
      this.sfx?.clearQueued();
      this.cineTraffic?.clear();
      this.cineWeapons?.clear();
      this.cineSirens?.clear();
      this.cineExodus?.clear();
      this.cineTide?.clear();
      this.cineClash?.clear();
      this.cineBassquake?.clear();
      this.cineCreaks?.clear();
      this.cineShips?.clear();
      this.cineFire?.clear();
      this.cineIce?.clear();
      this.cineMix?.clear();
      this.music?.onState(to);
      this.silenceUntil = -1;
      this.silenceDepth = 1;
    }
    if (to === 'paused') this.veh?.hornOff();
    this.applyMix();
  }

  private onHorn(on: boolean, pos: { x: number; y: number; z: number }): void {
    if (!on) {
      this.veh?.hornOff();
      return;
    }
    const v = this.ctx.vehicle;
    if (!this.live() || !v.active || v.state.exploded || this.ctx.game.mode === 'plane') return;
    this.veh?.hornOn(pos, (v.build?.model ?? null) as CarModelId | null);
    this.cineTraffic?.replyTo(pos); // the drivers around you honk back
  }

  /** F01: the last fx.blast (x, y, z, performance.now()); its legacy 'explosion' right after must not boom twice. */
  private readonly lastBlast = new THREE.Vector4(0, 0, 0, -1e9);

  /**
   * Z02: a car explosion throws 6–12 parts in ONE frame and every clank recipe builds ~20 WebAudio nodes (+ the
   * first-call JIT of each recipe): the burst was most of the audio stall on the first explosion. Parts queue here
   * (ring of 8, extras dropped: the boom covers them) and play one per frame (≤ 130 ms later, parts don't all land
   * at once anyway).
   */
  private readonly partQ = Array.from({ length: 8 }, () => ({ part: '', position: new THREE.Vector3() }));
  private partHead = 0;
  private partN = 0;

  private queuePart(e: GameEvents['partDetached']): void {
    if (!this.live() || this.partN >= this.partQ.length) return;
    const q = this.partQ[(this.partHead + this.partN) % this.partQ.length];
    q.part = e.part;
    q.position.copy(e.position);
    this.partN++;
  }

  /** One queued part clank per frame (see partQ). */
  private playPart(): void {
    if (this.partN <= 0) return;
    const q = this.partQ[this.partHead];
    this.partHead = (this.partHead + 1) % this.partQ.length;
    this.partN--;
    this.live()?.partDetached(q);
  }

  private onExplosion(e: GameEvents['explosion']): void {
    if (!this.live() || !this.ac) return;
    const now = this.ac.currentTime;
    // Only the player's own car blowing up silences its engine and lights the wreck-fire loop: part-4 blasts are
    // everywhere (D01 bridges every weapon / F01 blast to 'explosion'; T7 ask). PlayerVehicle.explode() sets
    // `exploded` before it emits. Checked before the blast dedupe: a car killed by a blast a few frames later still burns.
    const v = this.ctx.vehicle;
    if (v?.active && v.state.exploded && !this.fire && this.fireStartAt < 0 && v.state.position.distanceToSquared(e.position) < 144) {
      this.fireStartAt = now + CONFIG.audio.explosion.fireDelay;
      this.veh?.silence();
    }
    const b = this.lastBlast;
    if (performance.now() - b.w < 350 && (e.position.x - b.x) ** 2 + (e.position.z - b.z) ** 2 < 100) return;
    const camD = this.ctx.engine.camera.position.distanceTo(e.position);
    if (camD < Math.max(150, (e.radius || 6) * 6)) this.explosionT = now;
    this.later(e.position, (p) => this.sfx?.explosion(p, e.force));
  }

  /** F01 tiered boom, delayed by distance like every far sound (the camera shake is queued the same way). */
  private onBlast(e: GameEvents['blast']): void {
    this.lastBlast.set(e.position.x, e.position.y, e.position.z, performance.now());
    if (!e.sound || !this.live() || !this.ac) return;
    const R = e.fireball;
    const camD = this.ctx.engine.camera.position.distanceTo(e.position);
    if (e.tier !== 'small' && camD < Math.max(150, e.radius * 4)) this.explosionT = this.ac.currentTime;
    // F11 slice 3: the silence beat (seen, not yet heard: the world holds its breath), sirens respond, a nuke's EMP
    const Sil = CINE.silence;
    if (Sil.enabled && this.cineMix?.on !== false && (e.tier === 'huge' || e.tier === 'nuke') && camD > Sil.minDist) {
      const now = this.ac.currentTime;
      const until = now + Math.min(Sil.maxWait, camD / CONFIG.audio.speedOfSound);
      if (now > this.silenceUntil + Sil.recover) this.silenceDepth = 1;
      this.silenceUntil = Math.max(this.silenceUntil, until);
      this.silenceDepth = Math.min(this.silenceDepth, e.tier === 'nuke' ? Sil.nuke : Sil.huge);
    }
    this.cineSirens?.onBlast(e.position, e.tier, camD);
    this.cineMix?.onBlast(e, camD); // F11: the sub layer + the pressure duck of a close one
    const far = CONFIG.audio.farMaxDistance;
    switch (e.tier) {
      case 'small':
        this.later(e.position, (p) => this.sfx?.bang(p, Math.max(2.5, R * 1.6)));
        break;
      case 'medium':
        this.later(e.position, (p) => {
          this.sfx?.explosion(p, Math.min(2, 0.8 + R / 10));
          if (R > 10) this.sfx?.bigBoom(p, R, 'secondary');
        }, far);
        break;
      case 'huge':
        this.later(e.position, (p) => this.sfx?.bigBoom(p, R, 'blast'), far * 1.5);
        break;
      case 'nuke':
        this.later(e.position, (p) => {
          this.sfx?.bigBoom(p, R, 'nuke');
          this.sfx?.bigBoom(p, R * 0.5, 'blast');
        }, far * 3);
        break;
    }
  }

  private onPlaneImpact(e: GameEvents['planeImpact']): void {
    if (e.outcome === 'landing') return; // touchdown event covers gentle landings
    const s = clamp((Math.log10(Math.max(1, e.energy)) - 5) / 3.5, 0.1, 1);
    const sv = Math.max(s, clamp((e.normalSpeed || 0) / 30, 0, 1));
    if (e.surface === 'water') this.later(e.position, (p) => this.sfx?.waterRoar(p, sv));
    else this.later(e.position, (p) => this.sfx?.heavyCrash(p, e.outcome === 'hardLanding' ? sv * 0.6 : sv));
  }

  private onStunt(e: GameEvents['stunt']): void {
    const s = this.live();
    const v = this.ctx.vehicle;
    if (!s || !v.active) return;
    if (e.kind === 'barrelRoll') s.rollWhoosh(v.state.position);
    else if (e.kind === 'cleanLanding' || e.kind === 'crashLanding') {
      this.veh?.suppressLanding();
      s.slam(v.state.position, clamp(0.5 + (e.airTime || 0) * 0.25, 0.5, 1.2), e.kind === 'crashLanding');
    }
  }

  private onCarReset(): void {
    this.stopFire();
    if (!this.live()) return;
    this.pendingStart = true;
    this.sfx?.respawn();
  }

  private stopFire(): void {
    this.fireStartAt = -1;
    if (this.fire) {
      this.fire.stop(0.45);
      this.fire = null;
    }
  }

  ui(kind: 'click' | 'confirm' | 'back' | 'toggle'): void {
    if (!this.ac) this.unlock();
    const ac = this.ac;
    if (!ac || !this.sfx || document.hidden) return;
    if (ac.state === 'running' || this.resuming) this.sfx.ui(kind);
  }

  // ─────────────────────────────── frame ───────────────────────────────
  private applyMix(): void {
    const ac = this.ac;
    if (!ac || !this.mixer) return;
    const D = CONFIG.audio.duck;
    const d = ((D as unknown as Record<string, DuckPreset>)[this.state] ?? D.driving) as DuckPreset;
    const since = ac.currentTime - this.explosionT;
    let extra = since < D.explosionRecover ? lerp(D.explosionAmbience, 1, Math.max(0, since) / D.explosionRecover) : 1;
    if (this.silenceUntil > 0) {
      // F11 silence beat: hold the dip until the wave arrives, then let the world back in
      const R = Math.max(0.1, CINE.silence.recover);
      const now = ac.currentTime;
      if (now < this.silenceUntil) extra = Math.min(extra, this.silenceDepth);
      else if (now < this.silenceUntil + R) extra = Math.min(extra, lerp(this.silenceDepth, 1, (now - this.silenceUntil) / R));
      else {
        this.silenceUntil = -1;
        this.silenceDepth = 1;
      }
    }
    // F11 slice 4: a far giant seen landing but not heard yet, the forest hushed after a near crack
    if (this.cineCreaks) extra = Math.min(extra, this.cineCreaks.ambienceK());
    this.duck.engine = d.engine;
    this.duck.sfx = d.sfx;
    this.duck.ambience = d.ambience;
    this.duck.cutoff = d.cutoff;
    // T7 hook (T7-N04): the camera under the water muffles the world (abyss sets the cap; 20000 = off)
    const uw = this.ctx.features.abyss?.muffleHz ?? 20000;
    if (uw < this.duck.cutoff) this.duck.cutoff = uw;
    this.mixer.apply(this.ctx.settings.values, this.duck, extra, D.duckTau, this.tunnel);
  }

  private runJobs(): void {
    // Worker mode: results arrive by message. Fallback: bake on the main thread within a small per-frame budget.
    this.baker?.step(CONFIG.audio.engine.bakeBudgetMs);
  }

  /** Probe the ocean around the listener (part-3 geography: west + south coasts; works offshore too). */
  private probeOcean(): void {
    const w = this.ctx.world;
    const L = this.listener.pos;
    const od = w?.oceanDistance?.bind(w);
    if (!od) {
      const dz = (w?.data?.coast?.shoreZ ?? 360) - L.z;
      this.ocean.dist = Math.max(0, dz);
      this.ocean.dirX = 0;
      this.ocean.dirZ = 1;
      return;
    }
    try {
      if (od(L.x, L.z) > 0) {
        this.ocean.dist = 0;
        return;
      }
      let best = 1e9;
      let sx = 0;
      let sz = 0;
      for (const r of [40, 110, 230]) {
        for (let k = 0; k < 8; k++) {
          const a = (k / 8) * Math.PI * 2;
          const dx = Math.cos(a);
          const dz = Math.sin(a);
          if (od(L.x + dx * r, L.z + dz * r) > 0) {
            if (r < best) best = r;
            sx += dx / r;
            sz += dz / r;
          }
        }
        if (best < 1e9) break;
      }
      this.ocean.dist = best === 1e9 ? 1e9 : best * 0.8;
      const n = len2(sx, sz);
      if (n > 1e-6) {
        this.ocean.dirX = sx / n;
        this.ocean.dirZ = sz / n;
      }
    } catch {
      this.ocean.dist = 1e9;
    }
  }

  update(dt: number): void {
    const ac = this.ac;
    if (!ac || !this.mixer || !this.sfx || !this.engine || !this.veh || !this.amb || !this.pool || !this.plane || !this.weather) return;
    if (ac.state !== 'running') return;
    const rdt = Math.min(0.1, Math.max(0, this.ctx.engine.realDt || 1 / 60));
    this.runJobs();
    const now = ac.currentTime;
    const { vehicle, engine, planes, env } = this.ctx;
    engine.camera.updateMatrixWorld();
    this.listener.update(engine.camera);
    this.camPos.copy(this.listener.pos);

    // H09: the fight drums while Vantor is on (8ths at ~143 bpm); F14's music (action level) takes over while it plays
    if (this.ctx.features.rival?.active && this.state === 'driving' && RIVAL.drums > 0 && !this.music?.playing) {
      this.drumT -= rdt;
      if (this.drumT < -0.5) this.drumT = 0;
      if (this.drumT <= 0) {
        this.drumT += 0.21;
        const step = this.drumN++ & 15;
        const k = FIGHT_DRUM[step];
        if (k > 0) this.sfx.fightDrum(RIVAL.drums * k, step % 8 === 0);
      }
    } else {
      this.drumT = 0;
      this.drumN = 0;
    }

    // tunnel (camera inside a tunnel tube → echo, muffled outside world)
    this.tunnelT -= rdt;
    if (this.tunnelT <= 0) {
      this.tunnelT = CONFIG.audio.tunnel.check;
      try {
        this.tunnelRaw = this.ctx.highways?.inTunnel?.(this.camPos) ? 1 : 0;
      } catch {
        this.tunnelRaw = 0;
      }
    }
    this.tunnel = damp(this.tunnel, this.state === 'driving' ? this.tunnelRaw : 0, 4, rdt);
    this.cineMix?.update(rdt, this.state); // F11: writes mixer.cine (pressure / cutoff / send) + the slow-mo TAPE
    this.music?.update(rdt, this.state); // F14: schedules the soundtrack, writes mixer.music.level
    this.applyMix();

    // delayed (speed-of-sound) one-shots
    for (let i = this.delayed.length - 1; i >= 0; i--) {
      const d = this.delayed[i];
      if (now >= d.at) {
        this.delayed.splice(i, 1);
        try {
          d.fn(d.pos, d.dist);
        } catch (err) {
          console.warn('[audio] delayed sound failed', err);
        }
      }
    }

    this.playPart();
    this.sfx.tick();
    this.cineTraffic?.update(now, rdt);
    this.cineWeapons?.update(now, rdt, this.state === 'driving');
    this.cineSirens?.update(now, rdt, this.state);
    this.cineCreaks?.update(now, this.state === 'driving' ? Math.max(0, dt || 0) : 0, rdt);
    this.cineShips?.update(now, rdt);
    this.cineFire?.update(rdt, this.state === 'driving' || this.state === 'title' || this.state === 'menu');
    this.cineIce?.update(rdt, this.state === 'driving');
    this.cineFireworks?.update(rdt);
    this.cineCircus?.update(rdt);
    this.cineParade?.update(rdt);
    this.cineFestival?.update(rdt);
    this.cineBassquake?.update(rdt, this.state === 'driving' || this.state === 'title' || this.state === 'menu');
    this.cineExodus?.update(rdt);
    this.cineTide?.update(rdt, this.state === 'driving');
    this.cineClash?.update(rdt, this.state === 'driving');
    this.cineSkyRecord?.update(rdt);

    const planeMode = this.ctx.game.mode === 'plane';
    const st = vehicle.state;
    const active = vehicle.active && !!vehicle.object && this.state !== 'garage' && !planeMode;
    if (this.pendingStart && active && this.engine.running) {
      this.pendingStart = false;
      if (!st.exploded) this.engine.start(st.position);
    }
    this.engine.update(now, rdt, st, active, vehicle.build);
    const alive = active && !st.exploded;
    const wx = env?.weather;
    // Interior = car hood/bumper view or the plane cockpit (not the wing camera, which `mode` also reports as 'hood').
    const view = this.ctx.cameraRig?.view;
    const interior = view
      ? view === 'hood' || view === 'cockpit' || !!this.ctx.planes?.inCockpitSequence
      : this.ctx.cameraRig?.mode === 'hood';
    this.veh.update(now, rdt, st, alive, vehicle.build?.model ?? null, {
      snow: wx?.snow ?? 0,
      wet: wx?.wetness ?? 0,
      turbo: !!(st.turboActive ?? this.turboEvt),
      gliding: !!st.airborne3?.gliding,
    });

    // burning car wreck
    if (this.fireStartAt > 0 && now >= this.fireStartAt) {
      this.fireStartAt = -1;
      if (active && st.exploded && !this.fire) this.fire = this.sfx.startFire(st.position);
    }
    if (this.fire) {
      if (!active || !st.exploded || this.fire.dead) this.stopFire();
      else this.fire.pos.copy(st.position);
    }

    // planes
    let burning: { pos: Vec3Like; amount: number } | null = null;
    try {
      const pieces = this.ctx.breakup?.pieces;
      if (pieces?.length) {
        let best = 1e9;
        for (const pc of pieces) {
          if (!pc || pc.burning <= 0.05 || !pc.object) continue;
          pc.object.getWorldPosition(this.tmpV);
          const d = this.tmpV.distanceToSquared(this.camPos);
          if (d < best) {
            best = d;
            burning = { pos: { x: this.tmpV.x, y: this.tmpV.y, z: this.tmpV.z }, amount: pc.burning };
          }
        }
      }
    } catch {
      burning = null;
    }
    const pActive = planeMode && !!planes?.active && this.state !== 'garage';
    this.plane.update(now, rdt, {
      active: pActive,
      state: planes.state,
      visual: planes.visual ?? null,
      interior: interior || !!planes.inCockpitSequence,
      sequence: !!planes.inCockpitSequence,
      burning,
    });
    this.sfx.updateHeld();
    // H01: wind rush with the hero's speed
    const hero = this.ctx.hero;
    const heroOn = !!hero?.active && this.state === 'driving';
    const hw = (CONFIG.features.hero as { windLevel?: number } | undefined)?.windLevel ?? 0.5;
    this.heroWind?.update(heroOn ? hero!.state.speed : 0, hw);
    // C07: skydiving wind (rises near the terrain in the wingsuit)
    const sd = this.ctx.features.skydive;
    const sl = (CONFIG.features.skydive as { windLevel?: number } | undefined)?.windLevel ?? 0.6;
    this.skyWind?.update(this.state === 'driving' && sd ? sd.windSpeed : 0, sl);
    // T8-N01: the Atlas gale breath (a 500 m/s "speed" = the full roar + the supersonic rumble), rising over 0.6 s
    const gale = (this.ctx.features as { heroAtlas?: { gale?: { on: boolean; k: number } } }).heroAtlas?.gale;
    this.galeWind?.update(this.state === 'driving' && gale?.on ? 200 + 300 * gale.k : 0, 0.95);
    this.cabinScream(rdt);
    this.crowdBed?.update(rdt, this.state === 'driving' ? 1 : 0);
    // H02: the Nova Beam charge hum / roar
    const hb = this.ctx.features.heroBeams;
    this.heroBeam?.update(rdt, heroOn && hb ? hb : null, 1);
    // H04: the transformation build-up, the held-form hum, the Violet crackle
    const hf = this.ctx.features.heroForms;
    this.heroForm?.update(rdt, heroOn && hf ? hf.sound : null, 1);
    // H07: the Sky Orb's hum / choir while gathering, its roar by distance once thrown (it flies on after a Become)
    const ho = this.ctx.features.heroOrb;
    this.heroOrb?.update(rdt, this.state === 'driving' && ho ? ho : null, this.ctx.engine.camera.position, 1);

    // weather
    this.weather.update(now, {
      rain: wx?.rain ?? 0,
      snow: wx?.snow ?? 0,
      storm: wx?.storm ?? 0,
      wind: (wx?.windSpeed ?? 3) + Math.abs(wx?.gust ?? 0),
      interior: interior || (pActive && !!planes.inCockpitSequence),
      tunnel: this.tunnel,
      altitude: this.camPos.y,
      wipers: interior && active && !st.exploded,
    });

    // ambience
    this.districtT -= rdt;
    if (this.districtT <= 0) {
      this.districtT = 0.3;
      try {
        this.district = this.ctx.world.districtAt(this.camPos.x, this.camPos.z) ?? 'downtown';
      } catch {
        this.district = 'downtown';
      }
    }
    this.oceanT -= rdt;
    if (this.oceanT <= 0) {
      this.oceanT = 0.5;
      this.probeOcean();
    }
    const presetNpc = Math.max(1, this.ctx.quality.current?.npcCount ?? 60);
    const alt = Math.max(0, this.camPos.y);
    this.amb.update(now, rdt, {
      night: env?.nightFactor ?? 0,
      npcDensity: alt > 80 ? 0 : (this.ctx.npcs?.activeCount ?? 0) / presetNpc,
      speedKmh: pActive ? planes.state.airspeedKmh || 0 : active ? st.speedKmh || 0 : 0,
      schedule: (this.state === 'driving' || this.state === 'menu' || this.state === 'title') && alt < 150,
      oceanDist: this.ocean.dist + Math.max(0, alt - 20) * 2.5,
      oceanDirX: this.ocean.dirX,
      oceanDirZ: this.ocean.dirZ,
      district: this.district,
      rain: wx?.rain ?? 0,
      altitude: alt,
    });
    // the beach concert (heard from afar: find it by ear)
    const cc = this.ctx.world?.data?.concert;
    if (this.concert && cc) {
      const s = cc.stage;
      this.stageV.set(s.x + Math.sin(s.yaw) * s.d * 0.5, s.top + 4, s.z + Math.cos(s.yaw) * s.d * 0.5);
      this.concert.update(this.stageV, this.state === 'driving' || this.state === 'menu' || this.state === 'title');
    }
    this.pool.update(now);
  }

  // ─────────────────────────────── Z13 · film sound ───────────────────────────────
  /**
   * The film's offline render. The whole graph (mixer, every module, feature synths that read `audio.ac`) is built on
   * an OfflineAudioContext; the context reports state 'running' and ignores resume / suspend / close from the game, and
   * its `destination` is a stereo sum (the features connect straight to it, as in live play). Each film step renders
   * exactly one frame of samples (suspend at the frame's end, resume), so a sound triggered during step k starts at
   * k / fps. Four output channels: 0–1 = the full mix (mixer limiter + feature synths), 2–3 = one-shots (the sfx bus,
   * post volume, + feature synths) through their own limiter.
   */
  private film: {
    oac: OfflineAudioContext;
    sr: number;
    fps: number;
    total: number;
    skip: number;
    /** T5 hook (FR-0010): spare frames for held preroll steps · the step just played gets no sound (none left). */
    spare: number;
    mute: boolean;
    step: number;
    started: boolean;
    finished: boolean;
    rendering: Promise<AudioBuffer> | null;
    buffer: AudioBuffer | null;
    realSuspend: (t: number) => Promise<void>;
    realResume: () => Promise<void>;
  } | null = null;

  /** Z13 --sound-sync: the speed of sound before the take (sounds start on their event's frame meanwhile). */
  private filmSos: number | null = null;

  /** Z13: car alarms the feature synths (parking decks, heavy machines) played / left out during this take. */
  private filmAlarms = { played: 0, leftOut: 0 };

  /**
   * Z13: may a car-alarm sound play now? Always true in the game; false only while a film take records without
   * --alarms (the caller then skips its alarm SOUND only: lights, events and counters stay). Counted for the take.
   */
  carAlarmSound(): boolean {
    if (!this.film || this.film.finished) return true;
    if (this.sfx?.noAlarms) {
      this.filmAlarms.leftOut++;
      return false;
    }
    this.filmAlarms.played++;
    return true;
  }

  /**
   * T2 hook (FR-0034): the sound of a film event on the event's own frame (the film log calls it once per logged
   * `fire_start` / `part_torn_off`): an ignition whoomph / a metal tear. Nothing outside a recording take.
   */
  filmCue(kind: 'ignite' | 'tear', pos: { x: number; y: number; z: number }, size: number, level = 1): boolean {
    const f = this.film;
    if (!f || f.finished || !this.sfx || !this.ac) return false;
    this.listener.update(this.ctx.engine.camera);
    return this.sfx.filmCue(kind, pos, size, level);
  }

  filmAudioBegin(o: { fps: number; frames: number; skipFrames: number; holdFrames?: number; music?: boolean; voices?: boolean; alarms?: boolean; ui?: boolean; sync?: boolean }): string {
    if (this.film) return 'error: film sound already recording';
    if (this.ac) return 'error: a live AudioContext exists (film sound needs a fresh headless page)';
    const OAC = (window as unknown as { OfflineAudioContext?: typeof OfflineAudioContext }).OfflineAudioContext;
    if (!OAC) return 'error: no OfflineAudioContext in this browser';
    const fps = Number(o.fps) > 0 ? Number(o.fps) : 30;
    const total = Math.max(1, Math.round(o.frames));
    const skip = Math.max(0, Math.min(total - 1, Math.round(o.skipFrames)));
    const spare = Math.max(0, Math.round(o.holdFrames ?? 0)); // T5 hook (FR-0010)
    const sr = 48000;
    const oac = new OAC({ numberOfChannels: 4, length: Math.round(((total + spare) * sr) / fps), sampleRate: sr });
    const realDest = oac.destination;
    realDest.channelInterpretation = 'discrete';
    const merger = oac.createChannelMerger(4);
    merger.connect(realDest);
    const stereo = (n: AudioNode) => {
      n.channelCount = 2;
      n.channelCountMode = 'explicit';
      n.channelInterpretation = 'speakers';
      return n;
    };
    const mainSum = stereo(oac.createGain());
    const sfxSum = stereo(oac.createGain());
    const featureIn = stereo(oac.createGain());
    const toPair = (src: AudioNode, a: number) => {
      const sp = oac.createChannelSplitter(2);
      src.connect(sp);
      sp.connect(merger, 0, a);
      sp.connect(merger, 1, a + 1);
    };
    toPair(mainSum, 0);
    const sfxLim = oac.createDynamicsCompressor();
    sfxLim.threshold.value = -2;
    sfxLim.knee.value = 0;
    sfxLim.ratio.value = 20;
    sfxLim.attack.value = 0.002;
    sfxLim.release.value = 0.12;
    sfxSum.connect(sfxLim);
    toPair(sfxLim, 2);
    featureIn.connect(mainSum);
    featureIn.connect(sfxSum);
    const realSuspend = OAC.prototype.suspend.bind(oac) as (t: number) => Promise<void>;
    const realResume = OAC.prototype.resume.bind(oac) as () => Promise<void>;
    const ok = () => Promise.resolve();
    Object.defineProperties(oac, {
      state: { get: () => 'running', configurable: true },
      destination: { get: () => featureIn, configurable: true },
      resume: { value: ok, configurable: true },
      suspend: { value: ok, configurable: true },
      close: { value: ok, configurable: true },
    });
    this.film = { oac, sr, fps, total, skip, spare, mute: false, step: 0, started: false, finished: false, rendering: null, buffer: null, realSuspend, realResume };
    this.create(oac as unknown as AudioContext);
    const m = this.mixer;
    if (!m || !this.sfx) {
      this.film = null;
      this.ac = null;
      return 'error: the offline mix could not be built';
    }
    // the mixer's limiter went to `destination` (= featureIn): send it to the full mix only
    m.limiter.disconnect();
    m.limiter.connect(mainSum);
    if (m.masterAnalyser) m.limiter.connect(m.masterAnalyser);
    m.buses.sfx.vol.connect(sfxSum);
    if (!o.music) m.buses.music.vol.disconnect();
    if (!o.ui) m.buses.ui.vol.disconnect();
    this.sfx.noVocals = !o.voices;
    this.sfx.noAlarms = !o.alarms;
    this.filmAlarms = { played: 0, leftOut: 0 };
    if (o.sync) {
      this.filmSos = CONFIG.audio.speedOfSound;
      CONFIG.audio.speedOfSound = 1e7; // no travel delay: every sound on its event's frame
    }
    this.unlocked = true;
    return `film sound: ${total} frames @ ${fps} fps (${skip} preroll), 48 kHz${o.music ? ' + music' : ''}${o.alarms ? ' + car alarms' : ''}${o.sync ? ', sound-sync (no travel delay)' : ''}`;
  }

  filmAudioReady(): boolean {
    return !!this.film && (this.baker?.pending ?? 0) === 0 && (this.engine?.pendingBakes ?? 0) === 0;
  }

  filmAudioActive(): boolean {
    return !!this.film && !this.film.finished;
  }

  /** T5 hook (FR-0010): the preroll step just played is held by `wait loaded`: one more frame to cut from the front. */
  filmAudioHold(): void {
    const f = this.film;
    if (!f || f.finished) return;
    if (f.spare > 0) {
      f.spare--;
      f.skip++;
      f.total++;
    } else f.mute = true;
  }

  filmAudioStep(): Promise<void> | null {
    const f = this.film;
    if (!f || f.finished) return null;
    if (f.mute) {
      f.mute = false;
      return null;
    }
    f.step++;
    if (f.step >= f.total) return this.filmFinish();
    const p = f.realSuspend(Math.round((f.step * f.sr) / f.fps) / f.sr);
    if (!f.started) {
      f.started = true;
      f.rendering = f.oac.startRendering();
    } else void f.realResume();
    return p;
  }

  private filmFinish(): Promise<void> {
    const f = this.film!;
    if (!f.started) {
      f.started = true;
      f.rendering = f.oac.startRendering();
    } else if (!f.finished) void f.realResume();
    return f.rendering!.then((buf) => {
      f.buffer = buf;
      f.finished = true;
    });
  }

  async filmAudioEnd(): Promise<{ wav: string; sfx: string; seconds: number; peak: number; sfxPeak: number; alarms: { played: number; leftOut: number } } | null> {
    const f = this.film;
    if (!f) return null;
    if (!f.finished) await this.filmFinish();
    const buf = f.buffer!;
    // car alarms over the whole render (preroll included): Sfx.alarm voices + the feature synths'
    const sc = this.sfx?.counts ?? {};
    const alarms = { played: (sc.alarm ?? 0) + this.filmAlarms.played, leftOut: (sc.alarmLeftOut ?? 0) + this.filmAlarms.leftOut };
    // tear the offline graph down: the next real gesture builds a fresh live context
    if (this.filmSos !== null) {
      CONFIG.audio.speedOfSound = this.filmSos;
      this.filmSos = null;
    }
    this.dispose();
    this.film = null;
    this.unlocked = false;
    const from = Math.round((f.skip * f.sr) / f.fps);
    const n = Math.max(0, Math.min(buf.length, Math.round((f.total * f.sr) / f.fps)) - from);
    const enc = (a: number, b: number) => {
      const L = buf.getChannelData(a).subarray(from), R = buf.getChannelData(b).subarray(from);
      const bytes = new Uint8Array(44 + n * 4);
      const dv = new DataView(bytes.buffer);
      const str = (o: number, t: string) => {
        for (let i = 0; i < t.length; i++) bytes[o + i] = t.charCodeAt(i);
      };
      str(0, 'RIFF');
      dv.setUint32(4, 36 + n * 4, true);
      str(8, 'WAVE');
      str(12, 'fmt ');
      dv.setUint32(16, 16, true);
      dv.setUint16(20, 1, true);
      dv.setUint16(22, 2, true);
      dv.setUint32(24, f.sr, true);
      dv.setUint32(28, f.sr * 4, true);
      dv.setUint16(32, 4, true);
      dv.setUint16(34, 16, true);
      str(36, 'data');
      dv.setUint32(40, n * 4, true);
      let peak = 0;
      for (let i = 0, o = 44; i < n; i++, o += 4) {
        const l = Math.max(-1, Math.min(1, L[i])), r = Math.max(-1, Math.min(1, R[i]));
        peak = Math.max(peak, Math.abs(l), Math.abs(r));
        dv.setInt16(o, l < 0 ? l * 0x8000 : l * 0x7fff, true);
        dv.setInt16(o + 2, r < 0 ? r * 0x8000 : r * 0x7fff, true);
      }
      let s = '';
      for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000) as unknown as number[]);
      return { b64: btoa(s), peak };
    };
    const main = enc(0, 1);
    const sfx = enc(2, 3);
    return { wav: main.b64, sfx: sfx.b64, seconds: n / f.sr, peak: Math.round(main.peak * 1000) / 1000, sfxPeak: Math.round(sfx.peak * 1000) / 1000, alarms };
  }

  dispose(): void {
    this.baker?.dispose();
    this.stopFire();
    this.cineTraffic?.clear();
    this.cineWeapons?.dispose();
    this.cineSirens?.clear();
    this.cineCreaks?.clear();
    this.cineShips?.clear();
    this.cineFire?.clear();
    this.cineMix?.dispose();
    this.music?.dispose();
    this.music = null;
    this.heroWind?.dispose();
    this.cineGround?.dispose();
    this.cineVortex?.dispose();
    this.cineBulwark?.dispose();
    this.cineSkyRecord?.dispose();
    this.cineTide?.dispose();
    this.cineClash?.dispose();
    this.cineBassquake?.dispose();
    this.skyWind?.dispose();
    this.galeWind?.dispose();
    this.crowdBed?.dispose();
    this.heroBeam?.dispose();
    this.heroForm?.dispose();
    this.heroOrb?.dispose();
    this.pool?.stopAll();
    this.ac?.close().catch(() => {});
    this.ac = null;
  }

  // ─────────────────────────────── debug ───────────────────────────────
  private installDebug(): void {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const self = this;
    const r3 = (v: number) => +v.toFixed(4);
    (window as unknown as { __audioDebug: unknown }).__audioDebug = {
      get state() {
        return self.ac?.state ?? 'none';
      },
      get unlocked() {
        return self.unlocked;
      },
      get sampleRate() {
        return self.ac?.sampleRate ?? 0;
      },
      get gameState() {
        return self.state;
      },
      /** Active (non-stolen) one-shot voices. */
      get voices() {
        return self.pool?.active.length ?? 0;
      },
      get liveVoices() {
        return self.pool?.liveCount ?? 0;
      },
      get cap() {
        return self.pool?.cap ?? 0;
      },
      get stats() {
        return { ...audioStats };
      },
      get engine() {
        const e = self.engine;
        return e ? { ...e.dbg, weights: e.dbg.weights.map((w) => +w.toFixed(2)), running: e.running, pending: e.pendingBakes } : null;
      },
      get vehicle() {
        return self.veh ? { ...self.veh.dbg } : null;
      },
      get ambience() {
        return self.amb ? { ...self.amb.dbg } : null;
      },
      get plane() {
        return self.plane ? { ...self.plane.dbg, spools: [...self.plane.dbg.spools] } : null;
      },
      get weather() {
        return self.weather ? { ...self.weather.dbg, tunnel: r3(self.tunnel) } : null;
      },
      get counts() {
        return self.sfx ? { ...self.sfx.counts } : {};
      },
      get bakeMs() {
        return { worker: !!self.baker?.usingWorker, ...(self.baker?.ms ?? {}) };
      },
      get pendingJobs() {
        return self.baker?.pending ?? 0;
      },
      get delayed() {
        return self.delayed.length;
      },
      get duck() {
        return { ...self.duck };
      },
      get fire() {
        return !!self.fire;
      },
      /** Instantaneous RMS per bus (post volume) + master (post limiter). */
      rms() {
        const m = self.mixer;
        if (!m) return null;
        return { engine: r3(m.rms('engine')), sfx: r3(m.rms('sfx')), ambience: r3(m.rms('ambience')), ui: r3(m.rms('ui')), master: r3(m.rms('master')) };
      },
      engineData(model: CarModelId) {
        return self.engine?.bakedData(model) ?? null;
      },
      raw(name: string) {
        return self.bank.raw[name] ?? null;
      },
      unlock() {
        self.onGesture();
      },
      /** Force the tunnel echo (0..1) for testing; -1 returns to detection. */
      tunnel(v: number) {
        if (v < 0) self.tunnelT = 0;
        else {
          self.tunnelRaw = v;
          self.tunnelT = 1e9;
        }
      },
      test(kind: string) {
        const s = self.live();
        const p = self.listener.pos;
        const at = { x: p.x + 4, y: p.y, z: p.z };
        if (!s) return false;
        switch (kind) {
          case 'alarm': s.alarm(at); break;
          case 'gull': s.gull(at); break;
          case 'songbird': s.songbird(at); break;
          case 'farHorn': s.farHorn(at); break;
          case 'passby': s.passby(at, 1); break;
          case 'scream': s.vocal(at, 'scream'); break;
          case 'whoa': s.vocal(at, 'whoa'); break;
          case 'pop': s.pop(self.ac!.currentTime, 1, at); break;
          case 'blowoff': s.blowoff(at, 1, false); break;
          case 'wiper': s.wiper(0.42); break;
          case 'caution': s.caution('caution'); break;
          case 'warning': s.caution('warning'); break;
          case 'thunder': s.thunder({ x: p.x + 300, y: p.y + 200, z: p.z }, 1, 400); break;
          case 'tear': s.tear(at, 1); break;
          case 'water': s.waterRoar(at, 1); break;
          case 'snap': s.strutSnap(at); break;
          default: s.ui(kind as 'click');
        }
        return true;
      },
    };
  }
}
