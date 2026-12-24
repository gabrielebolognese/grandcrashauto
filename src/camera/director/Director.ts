import * as THREE from 'three';
import { reportError } from '../../core/debugOverlay';
import { len2, len3 } from '../../core/math';
import { G, groups, RAPIER } from '../../core/Physics';
import type { CameraOverride, CameraOverridePose, GameContext } from '../../game/contracts';
import { CamPose, easeInOutSine } from '../camMath';
import { type GiantFall, GiantFalls, type LastRequest } from './GiantFalls';
import { createShots, groundAt, type Shot, type ShotKind, ShotScene, type TimberShot } from './Shots';

declare module '../../core/events' {
  interface GameEvents {
    /**
     * F03 interest feed: "something worth filming happens here" (F01 tier ≥ medium, F04 meteors, F05, F07, F13, Y04,
     * Y05, the hero's finishers…). score ≈ magnitude (1 = worth a take-over next to you; the director multiplies it by
     * proximity and novelty). predictedAt = seconds until it happens (meteor ETA, a dive): the director pre-places an
     * anticipation lens at `position`, looking back at `subject`. radius = size of the moment (m).
     */
    bigMoment: { position: THREE.Vector3; score: number; kind: string; subject?: THREE.Object3D | null; predictedAt?: number; radius?: number };
    /** F03: a director shot starts (on) / the director hands the camera back (on false). F14 stingers, F11 mix. */
    directorShot: { kind: string; on: boolean };
    /** F03: debris / a body flew within 3 m of the director's lens (glass crack + dirt on the screen). */
    'director.lensHit': { position: THREE.Vector3 };
  }
}

export type DirectorMode = 'off' | 'on' | 'auto';
export type DirectorFreq = 'low' | 'normal' | 'high';

/** A feature asking for a shot (D03 side-on collapses, E01 eruptions, Y04/Y05 boss moments). Scored like an event
 * worth 1.2 (× proximity × novelty) unless `score` says otherwise. */
export interface DirectorRequest {
  position: THREE.Vector3;
  kind?: string;
  prefer?: ShotKind | 'side';
  subject?: THREE.Object3D | null;
  /** Shot length (real s, clamped 1.2–6). */
  duration?: number;
  /** Seconds until the moment happens (anticipation when ≥ 1.5). */
  predictedAt?: number;
  radius?: number;
  score?: number;
}

/**
 * G03 WATCH IT: a subject followed until it hits (your abandoned plane diving into the city). Flyby passes while it
 * falls, a lens waiting at the predicted impact for the last seconds, the impact in slow motion, then the cut.
 */
export interface DirectorFollow {
  subject: THREE.Object3D;
  /** Subject length (m): jumbo 70. */
  size: number;
  /** Take name (slate, novelty), default 'follow'. */
  kind?: string;
  /** Writes the predicted impact (LOCAL) into `out`, returns GAME seconds to it (< 0 = unknown: climbing, level). */
  predict(out: THREE.Vector3): number;
  /** False once it hit (or is gone): the impact beat plays where it was. */
  alive(): boolean;
  /** Its velocity (LOCAL m/s, game time), or null. */
  velocity?(out: THREE.Vector3): THREE.Vector3 | null;
  /** Longest follow (real s), default 90. */
  maxSeconds?: number;
}

/** A "watch it" offer (G03 ghost plane): a context button; O / pad DIRECTOR / a tap runs it while it is up. */
export interface DirectorOffer {
  id: string;
  label: string;
  icon: string;
  /** Real seconds it stays up. */
  seconds: number;
  /** Runs it (report text; "error: …" shows as a toast). */
  run(): string;
  /** T2-N12: stays up (and runs) while a director shot is on screen (🎥 RIDE takes the camera from the shot). */
  overShot?: boolean;
}

/** ctx.director (optional GameContext member) and ctx.features.director. */
export interface DirectorApi {
  readonly on: boolean;
  readonly mode: DirectorMode;
  /** G13: switch the mode (saved, like O / the 🎬 chip); toast = say so. */
  setMode?(m: DirectorMode, toast?: boolean): void;
  /** G13: how often it takes over (low / normal / high), saved. */
  readonly freq?: DirectorFreq;
  setFreq?(f: DirectorFreq): void;
  /** The shot on screen, null when the player's camera is live. */
  readonly shot: ShotKind | null;
  /** True when the request took (or will take) the camera. */
  request(o: DirectorRequest): boolean;
  /** Hand the camera back now. */
  cancel(): void;
  /**
   * U02 slice C (a tapped ring on the map): cut to a LOCAL point now, framed for a moment of `radius` m (a wide shot
   * for big blasts, an orbit otherwise), for `seconds` (real). Works with the director off (one take). Report text.
   */
  cut?(at: THREE.Vector3, o?: { radius?: number; seconds?: number; kind?: ShotKind }): string;
  /** G03: follow a falling subject down to its impact (works with the director off: one take). Report text. */
  follow?(f: DirectorFollow): string;
  /**
   * T2-N06 storyboard: hold the automatic take-overs off while `owner` is on (the saved mode is untouched); forced
   * shots (`take`, `cut`) still run, without the take slate.
   */
  suspend?(owner: string, on: boolean): void;
  /** T2-N06: a forced shot now: kind null = the best for the subject; at (LOCAL) null = on you. Report text. */
  take?(kind: ShotKind | null, at: THREE.Vector3 | null, seconds: number, radius?: number): string;
  /** G03: offer a take for `seconds` (WATCH IT context button; O / pad DIRECTOR run it meanwhile); null = withdraw it
   * (only if `id` matches the live one when given). */
  offer?(o: DirectorOffer | null, id?: string): void;
  /** T2-N12: the lens crack + dirt overlay now (shrapnel cam impacts). */
  lensCrack?(): void;
}

declare module '../../game/contracts' {
  interface GameContext {
    /** F03 director camera (T2). Optional: absent with ?no=director. */
    director?: DirectorApi;
  }
}

/** The feature's live config (CONFIG.features.director), read at use time. */
export interface DirectorTuning {
  threshold: number;
  thresholdLow: number;
  thresholdHigh: number;
  cooldown: number;
  minGap: number;
  slowScale: number;
  slowHold: number;
  slowOut: number;
  shotMin: number;
  shotMax: number;
  witnessChance: number;
  proximityRange: number;
  noveltyWindow: number;
  antMin: number;
  antLead: number;
  impactHold: number;
  orbitLen: number;
  wideLen: number;
  topLen: number;
  witnessLen: number;
  blendIn: number;
  blendOut: number;
  cancelBlend: number;
  jumpMinDist: number;
  landLead: number;
  impactMin: number;
  impactMag: number;
  impactFreeze: number;
  fireGuard: number;
  lensHitRadius: number;
  lensHitSpeed: number;
  giantRange: number;
  giantIntro: number;
  giantBack: number;
  giantLand: number;
  giantHold: number;
  timberLen: number;
  wormLen: number;
  trunkLen: number;
}

/** What the feature shows around the shots (DOM: letterbox, witness phone frame, lens crack). */
export interface DirectorView {
  cinematic(on: boolean, instant?: boolean): void;
  shot(kind: ShotKind | null): void;
  lensHit(): void;
  /** A take-over starts: take number + the moment's kind (slate, clap) + an optional note (a giant's name). */
  take?(n: number, kind: string, note?: string): void;
  /** The impact slow-mo hits. */
  impact?(): void;
  /** W04 giants: offer a take as the WATCH IT context button (null = withdraw `id`). */
  offer?(o: DirectorOffer | null, id?: string): void;
}

type Phase = 'idle' | 'pre' | 'hold' | 'post';
type SubjectMode = 'none' | 'car' | 'plane' | 'walker' | 'playable' | 'object' | 'giant';
type CancelReason = 'camera' | 'replaced' | 'state' | 'mode' | 'reset' | 'menu' | 'blocked' | 'user' | 'force' | 'fire';

interface Cand {
  live: boolean;
  kind: string;
  score: number;
  readonly pos: THREE.Vector3;
  radius: number;
  own: boolean;
  subject: THREE.Object3D | null;
  /** Real seconds to the moment (< 0 = it is happening now). */
  eta: number;
  prefer: ShotKind | null;
  sideOn: boolean;
  /** Shot length asked for (real s, < 0 = default). */
  dur: number;
  /** It is an impact (slow-mo + cut) rather than a framing request. */
  impact: boolean;
  /** Commands: no threshold / cooldown. */
  force: boolean;
  at: number;
}

const RING = 16;
const OWNER = 'director';
const PRE_MAX = 12;
const POST_KINDS: ReadonlySet<ShotKind> = new Set(['orbit', 'wide', 'top', 'witness']);
const PLANE_SIZE: Record<string, number> = { prop: 10, bizjet: 20, airliner: 38, jumbo: 70 };
const CRASH_OUTCOMES: ReadonlySet<string> = new Set(['groundCrash', 'waterCrash', 'building']);
/** F01 tiers (small | medium | huge | nuke) → magnitude. */
const BLAST_TIER: Record<string, number> = { small: 0.35, medium: 0.8, large: 1.25, huge: 2, nuke: 3 };
const LENS_GROUPS = groups(G.ALL, G.PROP | G.NPC | G.DEBRIS | G.PLANE | G.PARKED);
const ROT = { x: 0, y: 0, z: 0, w: 1 };
const clamp = (v: number, a: number, b: number) => (v < a ? a : v > b ? b : v);

const GIANT_SHOTS: ReadonlySet<ShotKind> = new Set(['timber', 'worm', 'crown']);
const km = (m: number) => (m < 950 ? `${Math.round(m)} m` : `${(m / 1000).toFixed(1)} km`);

const _p = new THREE.Vector3();
const _v = new THREE.Vector3();
const _raw = new THREE.Vector3();

type Vec = { x: number; y: number; z: number };
const vecOf = (e: unknown, key = 'position'): Vec | null => {
  const p = (e as Record<string, unknown> | null)?.[key] as Partial<Vec> | undefined;
  return p && Number.isFinite(p.x) && Number.isFinite(p.y) && Number.isFinite(p.z) ? (p as Vec) : null;
};

/**
 * F03 · Director camera (T2): an invisible film crew. Big moments (events, predicted impacts, feature requests) are
 * scored magnitude × proximity × novelty into a 16-slot ring; above the threshold the director takes the camera through
 * the rig's override (CameraRig.setOverride / lateUpdate, composed over whatever drove the camera: car, plane, walker,
 * hero), plays a short sequence — anticipation or low track → the impact in slow motion (0.25× for 1.2 s, eased back
 * over 0.8 s) → one cut to an orbit or a wide (the 180° rule kept) → home in 0.8 s — and gives the camera back. Any
 * touch of the camera (C, pad CAM, a drag), pause, a menu, a mode change or another override cancels it at once.
 * Everything runs on real time; no allocation per frame (events are copied into the ring).
 */
export class Director implements DirectorApi {
  mode: DirectorMode = 'on';
  freq: DirectorFreq = 'normal';
  slowmo = true;
  view: DirectorView | null = null;

  private clock = 0;
  private phase: Phase = 'idle';
  private cur: Shot | null = null;
  private readonly shots = createShots();
  readonly scene = new ShotScene();
  private readonly out = new CamPose();
  private readonly ring: Cand[] = [];
  private ringI = 0;
  private readonly novelty = new Map<string, number>();
  private readonly focus = new THREE.Vector3();
  private focusOk = false;

  // sequence
  private seqKind = '';
  private seqStart = 0;
  private shotStart = 0;
  private shotEnd = 0;
  private expectAt = -1;
  private impactAt = -1;
  private holdUntil = 0;
  private prefer: ShotKind | null = null;
  private reqDur = -1;
  private hadPre = false;
  private landingCut = false;
  private forced = false;
  private readonly posts: ShotKind[] = ['orbit', 'orbit', 'orbit', 'orbit'];
  private postN = 0;
  private postI = 0;
  private lastPost: ShotKind = 'wide';
  private lastStart = -1e9;
  private lastEnd = -1e9;
  private lastJumpAt = -1e9;
  private lastFireAt = -1e9;
  private lastHomingAt = -1e9;
  private readonly lastMoment = new THREE.Vector3();
  private lastMomentAt = -1e9;
  private lastMomentR = 10;
  takeovers = 0;
  lastScore = 0;
  /** force(): the shot frames you (nothing else to look at), so it follows you. */
  private followHint = false;

  // subject
  private subjMode: SubjectMode = 'none';
  private subjObj: THREE.Object3D | null = null;
  private subjInit = false;
  private readonly prevRaw = new THREE.Vector3();
  /** Own framing shots with nothing else to look at follow the subject (the moment moves with it). */
  private followSubject = false;
  /** A take-over happened this frame (its subject is already sampled). */
  private fresh = false;
  /** G03 follow(): the subject falling toward its impact (flyby passes → the waiting lens → the hit). */
  private fol: DirectorFollow | null = null;

  // W04 giants: the falls in progress and the one this sequence films
  private readonly falls: GiantFalls;
  private gp: GiantFall | null = null;
  /** Asked for (command / WATCH IT / director off): no hand-back during the intro. */
  private gForced = false;
  private gIntroEnd = 0;
  /** The landing happened before this take started: the cut without slow motion. */
  private gLate = false;
  private readonly lastReq: LastRequest = { at: -1, kind: '', subject: null, pos: new THREE.Vector3(), eta: -1 };

  // impact slow-mo ('director' time hold)
  private slowT = -1;
  private slowS = 0.25;
  private slowH = 1.2;
  private slowO = 0.8;
  private slowHeld = false;

  // lens hits
  private lensT = 0;
  private lensDone = false;
  private lensFound = false;
  private ball: RAPIER.Ball | null = null;
  private ballR = 0;
  private readonly lensV = { x: 0, y: 0, z: 0 };
  private readonly lensCb = (col: RAPIER.Collider): boolean => {
    const b = col.parent();
    if (!b || !b.isDynamic()) return true;
    const v = b.linvel(this.lensV);
    const s = this.cfg.lensHitSpeed;
    if (v.x * v.x + v.y * v.y + v.z * v.z > s * s) {
      this.lensFound = true;
      return false;
    }
    return true;
  };

  private unsubs: (() => void)[] = [];

  /** The rig's override: the director's pose, composed over the live camera; the rig ends it on C / drag / F2. */
  private readonly ovr: CameraOverride = {
    owner: OWNER,
    blendIn: 0,
    blendOut: 0.8,
    shake: true,
    cancellable: true,
    pose: (_dt: number, out: CameraOverridePose) => {
      if (this.phase === 'idle') return false;
      out.pos.copy(this.out.pos);
      out.quat.copy(this.out.quat);
      out.fov = this.out.fov;
      return true;
    },
    pivot: () => (this.scene.hasSubject ? this.scene.subject : null),
    onEnd: (reason) => {
      if (reason !== 'done') this.cancel(reason === 'replaced' ? 'replaced' : 'camera');
    },
  };

  constructor(
    private readonly ctx: GameContext,
    private readonly cfg: DirectorTuning,
  ) {
    for (let i = 0; i < RING; i++) {
      this.ring.push({ live: false, kind: '', score: 0, pos: new THREE.Vector3(), radius: 10, own: false, subject: null, eta: -1, prefer: null, sideOn: false, dur: -1, impact: true, force: false, at: 0 });
    }
    this.falls = new GiantFalls(ctx);
  }

  // ─────────────────────────────── API ───────────────────────────────
  get on(): boolean {
    return this.mode !== 'off' && this.holds.size === 0;
  }

  /** T2-N06: owners holding the automatic take-overs off (a storyboard playing); forced shots still run, quietly. */
  private readonly holds = new Set<string>();
  suspend(owner: string, on: boolean): void {
    if (on) this.holds.add(owner);
    else this.holds.delete(owner);
  }
  get suspended(): boolean {
    return this.holds.size > 0;
  }

  get shot(): ShotKind | null {
    return this.phase === 'idle' ? null : (this.cur?.kind ?? null);
  }

  get phaseName(): string {
    return this.phase;
  }

  get shotTime(): number {
    return this.phase === 'idle' ? 0 : this.clock - this.shotStart;
  }

  get subjectName(): string {
    return this.subjMode;
  }

  get sequenceKind(): string {
    return this.phase === 'idle' ? '' : this.seqKind;
  }

  threshold(): number {
    const c = this.cfg;
    return this.freq === 'low' ? c.thresholdLow : this.freq === 'high' ? c.thresholdHigh : c.threshold;
  }

  request(o: DirectorRequest): boolean {
    // W04 × D03: a giant's topple is announced here (tip subject + predicted landing) right before 'giantFall'
    if (o?.subject && o.position && Number.isFinite(o.position.x)) {
      const r = this.lastReq;
      r.at = this.clock;
      r.kind = o.kind ?? '';
      r.subject = o.subject;
      r.pos.copy(o.position);
      r.eta = Number.isFinite(o.predictedAt) ? (o.predictedAt as number) : -1;
    }
    if (!this.on || !o?.position || !Number.isFinite(o.position.x)) return false;
    const prefer = o.prefer === 'side' ? 'wide' : o.prefer && this.shots[o.prefer] ? o.prefer : null;
    const eta = Number.isFinite(o.predictedAt) && (o.predictedAt as number) > 0 ? (o.predictedAt as number) / Math.max(0.05, this.ctx.engine.timeScale) : -1;
    const pre = eta >= this.cfg.antMin ? eta : -1;
    const score = this.intake(o.kind || 'request', o.position, Number.isFinite(o.score) ? (o.score as number) : 1.2, o.radius ?? 15, false, o.subject ?? null, pre, prefer, true, o.prefer === 'side', o.duration ?? -1, false);
    return score >= this.threshold() && !this.blocked() && this.cooledDown();
  }

  cancel(reason: CancelReason = 'user'): void {
    if (this.phase === 'idle') return;
    this.phase = 'idle';
    this.fol = null;
    const g = this.gp;
    this.gp = null;
    if (g) {
      // you took the camera back (or fired: you aim with it): no automatic return for the landing (WATCH IT LAND
      // stays offered); anything else (a reset, a mode change, a menu) still gets the landing
      const user = reason === 'camera' || reason === 'user' || reason === 'fire';
      if (user) g.declined = true;
      if (!g.landed && (g.stage === 'intro' || (g.stage === 'landing' && !user))) {
        g.stage = 'away';
        this.offerGiant(g);
      } else g.stage = 'done';
    }
    const kind = this.cur?.kind ?? '';
    this.cur = null;
    this.lastEnd = this.clock;
    this.stopSlow();
    // T2-N12: only let go of OUR lens (a shrapnel ride may own the rig by now)
    if (reason !== 'camera' && reason !== 'replaced' && (!this.ctx.cameraRig.override || this.ctx.cameraRig.override === this.ovr)) {
      const cut = reason === 'state' || reason === 'menu' || reason === 'mode' || reason === 'reset' || reason === 'fire';
      this.ctx.cameraRig.setOverride?.(null, cut ? 0 : this.cfg.cancelBlend);
    }
    this.view?.cinematic(false, true);
    this.view?.shot(null);
    this.ctx.events.emit('directorShot', { kind, on: false });
  }

  setMode(m: DirectorMode): void {
    this.mode = m;
    if (m === 'off') this.cancel('user');
  }

  // ─────────────────────────────── lifecycle ───────────────────────────────
  init(): void {
    const { events } = this.ctx;
    const on = (name: string, fn: (e: unknown) => void) => this.unsubs.push(events.on(name, fn));
    on('explosion', (e) => this.onExplosion(e));
    on('planeExplosion', (e) => this.onPlaneExplosion(e));
    on('planeImpact', (e) => this.onPlaneImpact(e));
    on('impact', (e) => {
      const s = Number((e as { strength?: unknown }).strength);
      const p = vecOf(e);
      if (p && s > this.cfg.impactMin && this.ctx.game.mode === 'car') this.intake('impact', p, s * this.cfg.impactMag, 5, true);
    });
    on('stunt', (e) => this.onStunt(String((e as { kind?: unknown }).kind ?? '')));
    // W04 giants (T3 ask): a toppling giant gets its own sequence; a landing / a shatter is a huge impact
    on('giantFall', (e) => this.onGiantFall(e));
    on('giantImpact', (e) => this.onGiantImpact(e));
    // other lanes' events, duck-typed (their owners declare them): F01 blasts, F04 meteors, F06 chaos events
    on('blast', (e) => {
      const p = vecOf(e);
      const tier = String((e as { tier?: unknown }).tier ?? '');
      const r = Number((e as { radius?: unknown }).radius);
      if (p && BLAST_TIER[tier]) this.intake('blast', p, BLAST_TIER[tier], Number.isFinite(r) && r > 0 ? r : 8 * BLAST_TIER[tier] + 4, false);
    });
    on('meteorImpact', (e) => {
      const p = vecOf(e);
      const r = Number((e as { radius?: unknown }).radius);
      if (p) this.intake('meteor', p, 2.4, Number.isFinite(r) && r > 0 ? r : 30, false);
    });
    on('chaosEvent', (e) => {
      const p = vecOf(e);
      const lvl = Number((e as { level?: unknown }).level);
      if (p) this.intake('chaos', p, 0.8 + 0.4 * (Number.isFinite(lvl) ? lvl : 1), 25, false);
    });
    on('bigMoment', (e) => {
      const m = e as { score?: unknown; kind?: unknown; subject?: unknown; predictedAt?: unknown; radius?: unknown };
      const p = vecOf(e);
      const score = Number(m.score);
      if (!p || !(score > 0)) return;
      // D03's landing beat of a giant we track: the giant sequence (giantImpact) owns that moment
      if (m.kind === 'collapse' && this.falls.match(_p.set(p.x, p.y, p.z), true)) return;
      const pa = Number(m.predictedAt);
      const eta = Number.isFinite(pa) && pa > 0 ? pa / Math.max(0.05, this.ctx.engine.timeScale) : -1;
      const subj = m.subject instanceof THREE.Object3D ? m.subject : null;
      const r = Number(m.radius);
      // far enough ahead: an anticipation lens waits for it; about to happen: filmed now
      this.intake(`moment.${String(m.kind ?? '')}`, p, score, Number.isFinite(r) && r > 0 ? r : 15, false, subj, eta >= this.cfg.antMin ? eta : -1);
    });
    // X01: you aim with the camera; firing gives it back (after the first beat of a shot), spraying keeps it yours
    on('weaponFired', () => {
      this.lastFireAt = this.clock;
      if (this.phase !== 'idle' && this.clock - this.seqStart > 0.6) this.cancel('fire');
    });
    on('stateChanged', (e) => {
      if ((e as { to?: string }).to !== 'driving') this.cancel('state');
    });
    on('modeChanged', () => this.cancel('mode'));
    on('carReset', () => {
      this.cancel('reset');
      // T1 hook (HEALTH-609): a shot that already ended (skipCinematic / natural end) left the bars on their
      // minimum on-time / fade-out, so the respawned car showed up letterboxed: bars off at once on every reset
      this.view?.cinematic(false, true);
    });
    on('planeSpawned', () => this.cancel('reset'));
    on('originShift', (e) => {
      const d = (e as { delta?: Vec }).delta;
      if (d) this.shift(d.x, d.z);
    });
  }

  dispose(): void {
    for (const u of this.unsubs) u();
    this.unsubs = [];
    this.falls.clear(); // before the cancel: nothing to offer any more
    this.lastReq.subject = null;
    this.cancel('state');
    this.stopSlow();
    if (this.ctx.cameraRig.override === this.ovr) this.ctx.cameraRig.setOverride?.(null, 0);
    this.ball = null;
  }

  private shift(dx: number, dz: number): void {
    this.scene.shift(dx, dz);
    for (const s of Object.values(this.shots)) s.shift(dx, dz);
    for (const c of this.ring) {
      c.pos.x -= dx;
      c.pos.z -= dz;
    }
    this.falls.shift(dx, dz);
    for (const v of [this.out.pos, this.focus, this.prevRaw, this.lastMoment, this.lastReq.pos]) {
      v.x -= dx;
      v.z -= dz;
    }
  }

  // ─────────────────────────────── per frame (postCamera slot) ───────────────────────────────
  update(): void {
    const { ctx } = this;
    const rdt = clamp(ctx.engine.realDt, 0, 0.1);
    this.clock += rdt;
    this.scene.budget = 4;
    this.updateFocus();
    this.stepSlow(rdt);
    const blocked = this.blocked();
    if (this.phase !== 'idle' && blocked) this.cancel(blocked === 'menu' ? 'menu' : 'blocked');
    try {
      // W04 giants: advance the falls (game time), start / resume their takes
      this.falls.step(rdt * Math.max(0, ctx.engine.timeScale), rdt, this.clock);
      if (this.gp) this.falls.tip(this.gp, this.scene.gTip);
      if (!blocked && !ctx.agent?.frozen) this.pollGiants();
      if (this.phase === 'idle') {
        if (this.on && !blocked && !ctx.agent?.frozen) {
          this.pollPredictions();
          this.pick();
        }
      } else this.pollImpact();
      if (this.phase !== 'idle') {
        if (!this.fresh) this.trackSubject(rdt);
        if (this.followSubject && this.scene.hasSubject) this.scene.impact.copy(this.scene.subject);
        this.stepSequence(rdt);
        this.checkLens(rdt);
      }
      this.fresh = false;
    } catch (err) {
      reportError('[director] update failed', err);
      this.cancel('blocked');
    }
    ctx.cameraRig.lateUpdate?.();
  }

  /** Why the director may not hold the camera right now (null = it may). */
  private blocked(): 'state' | 'replay' | 'missiles' | 'menu' | null {
    const { ctx } = this;
    if (ctx.game.state !== 'driving') return 'state';
    if (ctx.replay.active) return 'replay';
    if (ctx.missiles?.controlling || ctx.missiles?.viewing) return 'missiles';
    if (!ctx.input.enabled) return 'menu';
    if (ctx.game.mode === 'editor') return 'menu'; // G06: the world editor's free-fly camera is never taken over
    if (ctx.cameraRig.override?.owner.startsWith('photo')) return 'menu'; // G15: free cam / drone / sweep are yours
    if (ctx.cameraRig.override?.owner === 'shrapnel') return 'menu'; // T2-N12: a shrapnel ride owns the lens
    if (ctx.cameraRig.override?.owner === 'skyframe') return 'menu'; // FR-0016: `camera frame` was asked for
    return null;
  }

  private cooledDown(): boolean {
    return this.clock - this.lastEnd >= this.cfg.cooldown && this.clock - this.lastStart >= this.cfg.minGap;
  }

  /** Where the player is (proximity is measured from here). */
  private updateFocus(): void {
    const { ctx } = this;
    const f = this.focus;
    this.focusOk = true;
    if (ctx.walker.active && ctx.walker.focus) f.copy(ctx.walker.focus);
    else if (ctx.game.mode === 'car') {
      if (ctx.vehicle.active) f.copy(ctx.vehicle.state.position);
      else f.copy(ctx.engine.camera.position);
    } else if (ctx.game.mode === 'plane') {
      const tg = ctx.planes.cameraTarget?.object;
      if (tg) tg.getWorldPosition(f);
      else f.copy(ctx.planes.state.position);
    } else {
      const pf = ctx.control.active?.focus;
      if (pf) f.copy(pf);
      else f.copy(ctx.engine.camera.position);
    }
    if (!Number.isFinite(f.x + f.y + f.z)) {
      f.copy(ctx.engine.camera.position);
      this.focusOk = false;
    }
  }

  // ─────────────────────────────── interest feed ───────────────────────────────
  /**
   * One candidate moment. Returns its score (magnitude × proximity × novelty). While a predicted impact is pending, an
   * event near it IS that impact; while a sequence plays, other moments are ignored.
   */
  private intake(
    kind: string, pos: Vec, mag: number, radius: number, own: boolean, subject: THREE.Object3D | null = null, eta = -1,
    prefer: ShotKind | null = null, impact = true, sideOn = false, dur = -1, force = false,
  ): number {
    // off: nothing takes the camera, but a running watch / forced shot still gets its impact
    if (!(mag > 0) || (!this.on && !force && this.phase !== 'pre')) return 0;
    // a giant's take waits for ITS landing (giantImpact / its state), not for the next blast nearby
    if (this.gp && this.phase !== 'idle' && !force) return 0;
    const R = clamp(Number.isFinite(radius) ? radius : 10, 1, 3000);
    if (impact && eta < 0) {
      this.lastMoment.set(pos.x, pos.y, pos.z);
      this.lastMomentAt = this.clock;
      this.lastMomentR = R;
    }
    if (this.phase === 'pre' && impact) {
      const sc = this.scene;
      const reach = Math.max(40, 3 * Math.max(sc.radius, R));
      const dx = pos.x - sc.impact.x, dy = pos.y - sc.impact.y, dz = pos.z - sc.impact.z;
      if (own || dx * dx + dy * dy + dz * dz < reach * reach) {
        _p.set(pos.x, pos.y, pos.z);
        this.impactNow(_p, R, false);
        return mag;
      }
    }
    if (this.phase !== 'idle' && !force) return 0;
    const dx = pos.x - this.focus.x, dy = pos.y - this.focus.y, dz = pos.z - this.focus.z;
    // bigger moments are seen from further away: a meteor 2 km off still gets filmed, a car fire across town doesn't
    const range = Math.max(1, this.cfg.proximityRange) * Math.max(1, mag);
    const prox = own || !this.focusOk ? 1 : clamp(1 - Math.sqrt(dx * dx + dy * dy + dz * dz) / range, 0, 1);
    const last = this.novelty.get(kind);
    const nov = last !== undefined && this.clock - last < this.cfg.noveltyWindow ? 0.5 : 1;
    const score = force ? 99 : mag * prox * nov;
    if (score < 0.2) return score;
    // one boom often arrives as several events (F01 blast + D01 explosion + bigMoment): merge them
    let c: Cand | null = null;
    for (const r of this.ring) {
      if (!r.live || this.clock - r.at > 0.5) continue;
      const ex = r.pos.x - pos.x, ey = r.pos.y - pos.y, ez = r.pos.z - pos.z;
      const m = Math.max(15, R, r.radius);
      if (ex * ex + ey * ey + ez * ez < m * m) {
        if (score <= r.score) return score;
        c = r;
        break;
      }
    }
    if (!c) {
      c = this.ring[this.ringI];
      this.ringI = (this.ringI + 1) % RING;
    }
    c.live = true;
    c.kind = kind;
    c.score = score;
    c.pos.set(pos.x, pos.y, pos.z);
    c.radius = R;
    c.own = own;
    c.subject = subject;
    c.eta = eta;
    c.prefer = prefer;
    c.sideOn = sideOn;
    c.dur = dur;
    c.impact = impact;
    c.force = force;
    c.at = this.clock;
    return score;
  }

  /** The best fresh candidate takes the camera when it clears the threshold (and the cooldowns). */
  private pick(): void {
    let best: Cand | null = null;
    for (const c of this.ring) {
      if (!c.live) continue;
      if (this.clock - c.at > 0.6) {
        c.live = false;
        continue;
      }
      if (!best || c.score > best.score) best = c;
    }
    if (!best) return;
    if (!best.force && (best.score < this.threshold() || !this.cooledDown() || this.clock - this.lastFireAt < this.cfg.fireGuard)) return;
    this.lastScore = best.score;
    this.takeOver(best);
    for (const c of this.ring) c.live = false;
  }

  /** Predicted impacts we can see coming: your car's jump landing, your plane homing on a target / ramming. */
  private pollPredictions(): void {
    const { ctx, cfg } = this;
    const ts = Math.max(0.05, ctx.engine.timeScale);
    if (ctx.game.mode === 'car' && ctx.vehicle.active && !ctx.walker.active) {
      const st = ctx.vehicle.state;
      const a = st.airborne3;
      if (!a?.active || st.exploded || this.clock - this.lastJumpAt < 3) return;
      const eta = a.predicted / ts;
      const flight = len2(st.velocity.x, st.velocity.z) * a.predicted + a.distance;
      if (eta < cfg.antMin || flight < cfg.jumpMinDist) return;
      this.landingPoint(_p);
      this.lastJumpAt = this.clock;
      this.intake('jump', _p, clamp(flight / 45, 0.9, 2.2), 6, true, null, eta, null, true);
    } else if (ctx.game.mode === 'plane' && ctx.planes.active && !ctx.planes.crashed && !ctx.walker.active) {
      if (this.clock - this.lastHomingAt < 5 || !this.homingTarget(_p)) return;
      const ps = ctx.planes.state;
      const eta = ps.position.distanceTo(_p) / Math.max(20, ps.velocity.length()) / ts;
      if (eta > cfg.antLead || eta < 1) return;
      this.lastHomingAt = this.clock;
      const size = PLANE_SIZE[String(ps.type)] ?? 18;
      this.intake('homing', _p, size >= 38 ? 2.2 : 1.6, clamp(size * 0.5, 8, 40), true, null, eta, 'anticipation', true);
    }
  }

  /** Where your car lands (ballistic, LOCAL). */
  private landingPoint(out: THREE.Vector3): THREE.Vector3 {
    const st = this.ctx.vehicle.state;
    const t = st.airborne3?.predicted ?? 0;
    out.copy(st.position).addScaledVector(st.velocity, t);
    out.y = groundAt(this.ctx, out.x, out.z);
    return out;
  }

  /** The point your plane is diving at: the gca homing target (`fly … target …`) or the missiles' ram intercept. */
  private homingTarget(out: THREE.Vector3): boolean {
    const { ctx } = this;
    // T1 hook (ASK-T2-mxpsobl1): the agent's public homing target (ABSOLUTE x / z, y = aim height), typed: a rename breaks the build
    const t = ctx.commands.homingTarget;
    if (t && Number.isFinite(t.x + t.y + t.z)) {
      out.set(t.x - ctx.origin.offset.x, t.y, t.z - ctx.origin.offset.z);
      return true;
    }
    const ram = ctx.planes.ramTarget?.() ?? null;
    if (ram && Number.isFinite(ram.x + ram.y + ram.z)) {
      out.copy(ram);
      return true;
    }
    return false;
  }

  // ─────────────────────────────── events → candidates ───────────────────────────────
  private onExplosion(e: unknown): void {
    const p = vecOf(e);
    if (!p) return;
    const r = Number((e as { radius?: unknown }).radius);
    const R = Number.isFinite(r) && r > 0 ? r : 6;
    const v = this.ctx.vehicle;
    const own = this.ctx.game.mode === 'car' && v.active && v.state.exploded && len2(p.x - v.state.position.x, p.z - v.state.position.z) < 10;
    this.intake('explosion', p, clamp(0.3 + R / 12, 0.3, 3) * (own ? 1.5 : 1), R, own);
  }

  private onPlaneExplosion(e: unknown): void {
    const m = e as { kind?: unknown; replay?: unknown; radius?: unknown };
    if (m.replay) return;
    const p = vecOf(e);
    if (!p) return;
    const kind = String(m.kind ?? '');
    const mag = kind === 'nuke' ? 3 : kind === 'total' ? 1.6 : kind === 'middle' || kind === 'tail' ? 1 : kind === 'missile' ? 0.9 : 0.55;
    const r = Number(m.radius);
    const ps = this.ctx.planes.state;
    const own = this.ctx.game.mode === 'plane' && len3(p.x - ps.position.x, p.y - ps.position.y, p.z - ps.position.z) < 120;
    // planes you shoot down only take over when they fall right next to you (user: your camera stays yours)
    this.intake('planeExplosion', p, own || kind === 'nuke' ? mag : mag * 0.7, Number.isFinite(r) && r > 0 ? r : 25, own);
  }

  private onPlaneImpact(e: unknown): void {
    const m = e as { outcome?: unknown; energy?: unknown; replay?: unknown };
    if (m.replay) return;
    const p = vecOf(e);
    if (!p) return;
    const outcome = String(m.outcome ?? '');
    const lg = Math.log10(Math.max(10, Number(m.energy) || 10));
    let mag = 0;
    if (CRASH_OUTCOMES.has(outcome)) mag = 1.2 + clamp(lg - 7, 0, 2) * 0.45;
    else if (outcome === 'ditching') mag = 1;
    else if (outcome === 'hardLanding') mag = 0.6;
    if (!mag) return;
    const ps = this.ctx.planes.state;
    const own = this.ctx.game.mode === 'plane' && len3(p.x - ps.position.x, p.y - ps.position.y, p.z - ps.position.z) < 150;
    this.intake('planeImpact', p, mag, clamp(8 + (lg - 6) * 8, 10, 45), own);
  }

  private onStunt(kind: string): void {
    if (this.ctx.game.mode !== 'car' || !this.ctx.vehicle.active) return;
    const p = this.ctx.vehicle.state.position;
    if (this.phase === 'pre' && this.subjMode === 'car' && (kind === 'cleanLanding' || kind === 'crashLanding')) {
      this.impactNow(p, 6, kind === 'cleanLanding');
      return;
    }
    if (kind === 'crashLanding') this.intake('crashLanding', p, 1, 6, true);
  }

  // ─────────────────────────────── W04 giants ───────────────────────────────
  /** `giantFall` {id, kind, position LOCAL (a shared temp), height, dirX, dirZ}: track it; update() films it. */
  private onGiantFall(e: unknown): void {
    const m = e as { id?: unknown; kind?: unknown; height?: unknown; dirX?: unknown; dirZ?: unknown };
    const p = vecOf(e);
    const H = Number(m.height);
    if (!p || !(H > 20)) return;
    _p.set(p.x, p.y, p.z);
    const f = this.falls.add(String(m.id ?? ''), String(m.kind ?? ''), _p, H, Number(m.dirX), Number(m.dirZ), this.clock, this.lastReq);
    if (!f) return;
    if (this.lastReq.subject === f.subject) this.lastReq.subject = null;
    // D03's generic side-on 'collapse' request for this very fall: the giant sequence replaces it
    for (const c of this.ring) {
      if (c.live && c.kind === 'collapse' && len2(c.pos.x - p.x, c.pos.z - p.z) < 0.8 * H + 60) c.live = false;
    }
    f.score = this.giantScore(f);
  }

  /** `giantImpact` {position LOCAL, length, energy}: the landing of a fall we track, else (a shatter) a huge impact. */
  private onGiantImpact(e: unknown): void {
    const p = vecOf(e);
    if (!p) return;
    _p.set(p.x, p.y, p.z);
    const f = this.falls.match(_p);
    if (f) {
      this.falls.land(f, _p, this.clock);
      if (this.gp === f && this.phase === 'pre') this.impactNow(f.impact, this.scene.radius, false);
      return;
    }
    // a later piece of a giant already down (D03 lands the blocks one by one): that landing was the moment
    if (this.falls.match(_p, true)) return;
    const L = Number((e as { length?: unknown }).length);
    if (Number.isFinite(L) && L > 0) this.intake('giant.hit', p, clamp(1.4 + L / 1200, 1.4, 3.2), clamp(0.25 * L, 30, 600), false);
  }

  /** magnitude (by height) × proximity (reaches giantRange × its height) × novelty. */
  private giantScore(f: GiantFall): number {
    const H = f.height;
    const cfg = this.cfg;
    const dx = f.base.x + f.dir.x * 0.5 * H - this.focus.x;
    const dz = f.base.z + f.dir.z * 0.5 * H - this.focus.z;
    const range = Math.max(2.5 * cfg.proximityRange, cfg.giantRange * H);
    const prox = this.focusOk ? clamp(1 - len2(dx, dz) / range, 0, 1) : 1;
    const last = this.novelty.get('giant');
    const nov = last !== undefined && this.clock - last < cfg.noveltyWindow ? 0.7 : 1;
    return clamp(1.5 + H / 1000, 1.6, 4) * prox * nov;
  }

  /** Every frame (not blocked): start a new fall's intro, come back for a landing, offer WATCH IT otherwise. */
  private pollGiants(): void {
    const ts = Math.max(0.05, this.ctx.engine.timeScale);
    for (const f of this.falls.list) {
      if (!f.live || f.stage === 'done' || f === this.gp) continue;
      const eta = this.falls.eta(f) / ts;
      if (f.stage === 'new') {
        if (!this.on || f.score < this.threshold()) {
          // not ours to take: offer it (the director off, or too far for a take-over)
          f.stage = 'away';
          f.declined = true;
          if (f.score > 0) this.offerGiant(f);
          continue;
        }
        // giants outrank anything else on screen (the blast that felled it included), but not another giant nor a
        // shot somebody asked for (it starts when that one ends)
        if (this.gp || (this.forced && this.phase !== 'idle') || this.clock - this.lastFireAt < this.cfg.fireGuard) continue;
        if (f.landed && this.clock - f.landedAt > 1.5) {
          f.stage = 'done';
          continue;
        }
        if (this.phase !== 'idle') this.cancel('force');
        this.startGiant(f, f.landed ? 'impact' : eta <= this.cfg.giantLand + 1 ? 'landing' : 'intro', false);
        return;
      }
      if (f.stage !== 'away' || f.declined || !this.on || this.phase !== 'idle' || this.clock - this.lastFireAt < 1.5) continue;
      // the landing we promised to come back for (or it came down early)
      if (f.landed) {
        if (this.clock - f.landedAt < 1) {
          this.startGiant(f, 'impact', false);
          return;
        }
        f.stage = 'done';
      } else if (eta <= this.cfg.giantLand) {
        this.startGiant(f, 'landing', false);
        return;
      }
    }
  }

  /**
   * Take the camera for a giant: 'intro' (timber ⇄ looking up), 'landing' (the drop-zone lens until the hit) or
   * 'impact' (it just landed: the impact beat, then the crane-up along the trunk).
   */
  private startGiant(f: GiantFall, stage: 'intro' | 'landing' | 'impact', forced: boolean): void {
    const { ctx, cfg } = this;
    const sc = this.scene;
    const H = f.height;
    if (this.phase !== 'idle') this.cancel('force');
    if (stage === 'intro') (this.shots.timber as TimberShot).newSequence();
    sc.gH = H;
    sc.gBase.copy(f.base);
    sc.gDir.copy(f.dir);
    this.falls.tip(f, sc.gTip);
    sc.impact.copy(f.impact);
    sc.radius = clamp(0.3 * H, 30, 1200);
    sc.eta = -1;
    sc.sinceImpact = -1;
    sc.sideOn = true;
    sc.hasWitness = false;
    // the line of action is the fall; every lens stays on the side the camera is on now (180° rule)
    sc.line.copy(f.dir);
    const cam = ctx.engine.camera.position;
    sc.side = (cam.x - f.base.x) * sc.line.z - (cam.z - f.base.z) * sc.line.x >= 0 ? 1 : -1;
    this.gp = f;
    this.gForced = forced;
    this.gLate = stage === 'impact' && this.clock - f.landedAt > 0.6;
    f.declined = false;
    this.subjMode = 'giant';
    this.subjObj = null;
    this.subjInit = false;
    sc.subjectSize = clamp(0.15 * H, 10, 400);
    sc.flying = true;
    sc.hasSubject = true;
    this.trackSubject(0);
    this.seqKind = stage === 'intro' ? 'giant' : 'giant.land';
    this.seqStart = this.clock;
    this.prefer = null;
    this.reqDur = -1;
    this.forced = forced;
    this.hadPre = stage !== 'impact';
    this.landingCut = false;
    this.impactAt = -1;
    this.expectAt = this.clock + this.falls.eta(f) / Math.max(0.05, ctx.engine.timeScale);
    this.lensDone = false;
    this.lensT = 0.2;
    this.lastStart = this.clock;
    this.lastScore = Math.max(1.4, f.score);
    this.novelty.set('giant', this.clock);
    this.takeovers++;
    this.view?.take?.(this.takeovers, this.seqKind, `${f.icon} ${f.name} · ${km(H)}`);
    this.view?.offer?.(null, `giant.${f.id}`);
    this.fresh = true;
    this.followSubject = false;
    this.followHint = false;
    this.ovr.blendIn = Math.max(0, cfg.blendIn);
    this.ovr.blendOut = Math.max(0, cfg.blendOut);
    for (const r of this.ring) r.live = false;
    if (stage === 'impact') {
      f.stage = 'landing';
      this.phase = 'post';
      this.impactNow(f.impact, sc.radius, false);
    } else {
      f.stage = stage;
      this.phase = 'pre';
      this.gIntroEnd = this.clock + cfg.giantIntro;
      this.startShot(stage === 'intro' ? 'timber' : 'crown');
    }
    if ((this.phase as Phase) === 'idle') return;
    ctx.cameraRig.setOverride?.(this.ovr);
    this.view?.cinematic(true);
  }

  /** WATCH IT FALL / LAND: the context button for a giant we are not filming (O / pad DIRECTOR / a tap). */
  private offerGiant(f: GiantFall): void {
    if (!this.view?.offer || !f.live || f.landed) return;
    const eta = this.falls.eta(f) / Math.max(0.05, this.ctx.engine.timeScale);
    if (eta < 1.5) return;
    const id = `giant.${f.id}`;
    this.view.offer({
      id, icon: f.icon, seconds: eta,
      label: f.stage === 'new' || this.clock - f.startedAt < 2 ? 'WATCH IT FALL' : 'WATCH IT LAND',
      run: () => this.watchGiant(f.id),
    });
  }

  /** `director giant [id]` / WATCH IT: film a falling giant now (works with the director off: a take you asked for). */
  watchGiant(id: string | null = null): string {
    const why = this.blocked();
    if (why) return `error: the director can't take the camera now (${why})`;
    const f = this.falls.find(id, this.focus);
    if (!f) return id ? `error: giant ${id} is not falling (giant fell ${id})` : 'error: no giant is falling (giant fell nearest drops one)';
    if (f.landed && this.clock - f.landedAt > 6) return `error: the ${f.name} is already down`;
    const eta = this.falls.eta(f) / Math.max(0.05, this.ctx.engine.timeScale);
    if (this.gp === f && this.phase !== 'idle') {
      // already on it (the director took it by itself): just no break until it lands
      this.gForced = true;
      this.forced = true;
      return `director: filming the ${f.name} (${km(f.height)}) to the end${f.landed ? '' : ` · it lands in ~${Math.round(eta)} s`}`;
    }
    this.startGiant(f, f.landed ? 'impact' : eta <= this.cfg.giantLand + 1 ? 'landing' : 'intro', true);
    if (this.phase === 'idle') return 'error: no shot to show';
    return `director: filming the ${f.name} (${km(f.height)})${f.landed ? ' on the ground' : ` · it lands in ~${Math.round(eta)} s`} · C / any camera drag hands the camera back`;
  }

  /** gca state: the giant being filmed (or the nearest falling one). */
  giantJson(): Record<string, unknown> | null {
    const f = this.gp ?? this.falls.find(null, this.focus);
    if (!f) return null;
    return {
      id: f.id, kind: f.kind, height: Math.round(f.height), stage: f.stage, filming: f === this.gp,
      landed: f.landed, eta: +(this.falls.eta(f) / Math.max(0.05, this.ctx.engine.timeScale)).toFixed(1),
    };
  }

  // ─────────────────────────────── the sequence ───────────────────────────────
  private takeOver(c: Cand): void {
    const { ctx, cfg } = this;
    const sc = this.scene;
    sc.impact.copy(c.pos);
    sc.radius = c.radius;
    sc.eta = -1;
    sc.sinceImpact = -1;
    sc.sideOn = c.sideOn;
    this.bindSubject(c);
    this.trackSubject(0);
    // line of action: where the subject is going, else the viewer's axis toward the moment
    const vel = this.subjectPhysVel(_v);
    if (sc.hasSubject && vel && len2(vel.x, vel.z) > 3) sc.line.set(vel.x, 0, vel.z);
    else sc.line.set(c.pos.x - ctx.engine.camera.position.x, 0, c.pos.z - ctx.engine.camera.position.z);
    if (sc.line.lengthSq() < 1e-4) sc.line.set(0, 0, 1);
    sc.line.normalize();
    // 180° rule: every lens of this sequence stays on the side the camera is on now
    const cam = ctx.engine.camera.position;
    const s = (cam.x - c.pos.x) * sc.line.z - (cam.z - c.pos.z) * sc.line.x;
    sc.side = s >= 0 ? 1 : -1;
    this.findWitness();
    this.seqKind = c.kind;
    this.seqStart = this.clock;
    this.prefer = c.prefer;
    this.reqDur = c.dur;
    this.forced = c.force;
    this.hadPre = false;
    this.landingCut = false;
    this.impactAt = -1;
    this.expectAt = -1;
    this.lensDone = false;
    this.lensT = 0.2;
    this.lastStart = this.clock;
    this.novelty.set(c.kind, this.clock);
    this.takeovers++;
    if (!this.holds.size) this.view?.take?.(this.takeovers, c.kind);
    this.fresh = true;
    this.followSubject = c.force && this.followHint;
    this.followHint = false;
    this.ovr.blendIn = Math.max(0, cfg.blendIn);
    this.ovr.blendOut = Math.max(0, cfg.blendOut);
    const preKind: ShotKind | null =
      c.prefer === 'anticipation' || c.prefer === 'track' || c.prefer === 'flyby'
        ? c.prefer
        : c.eta >= cfg.antMin
          ? sc.hasSubject && !sc.flying && this.subjMode === 'car' ? 'track' : 'anticipation'
          : null;
    const wantsPre = preKind !== null && (c.eta >= cfg.antMin || c.prefer === 'anticipation' || (!c.impact && (c.prefer === 'track' || c.prefer === 'flyby')));
    if (wantsPre && preKind) {
      this.phase = 'pre';
      this.hadPre = true;
      sc.eta = c.eta;
      this.expectAt = c.eta > 0 ? this.clock + c.eta : this.clock + (c.dur > 0 ? c.dur : preKind === 'anticipation' ? 8 : 4);
      this.startShot(preKind);
    } else if (c.impact) {
      this.phase = 'post';
      this.impactNow(null, c.radius, false);
    } else {
      // a framing request (commands, requests without an impact): one shot, no slow-mo
      this.phase = 'post';
      this.posts[0] = c.prefer && POST_KINDS.has(c.prefer) ? c.prefer : 'orbit';
      this.postN = 1;
      if (this.posts[0] === 'witness') this.posts[this.postN++] = 'wide';
      this.postI = 0;
      this.nextPost();
    }
    if ((this.phase as Phase) === 'idle') return; // nextPost had nothing to show
    ctx.cameraRig.setOverride?.(this.ovr);
    this.view?.cinematic(true);
  }

  private startShot(kind: ShotKind): void {
    const shot = this.shots[kind];
    shot.length = this.lengthFor(kind);
    shot.begin(this.ctx, this.scene);
    if (kind === 'flyby') shot.length = clamp(shot.length, this.cfg.shotMin, this.cfg.shotMax);
    this.cur = shot;
    this.shotStart = this.clock;
    this.shotEnd = this.clock + shot.length;
    this.out.copy(shot.pose);
    this.view?.shot(kind);
    this.ctx.events.emit('directorShot', { kind, on: true });
  }

  private lengthFor(kind: ShotKind): number {
    const c = this.cfg;
    if (kind === 'timber') return clamp(c.timberLen, c.shotMin, 12);
    if (kind === 'worm') return clamp(c.wormLen, c.shotMin, 12);
    if (kind === 'trunk') return clamp(c.trunkLen, c.shotMin, 12);
    if (kind === 'crown') return 30; // held until the landing
    const req = this.reqDur > 0 ? this.reqDur : -1;
    const base = kind === 'orbit' ? c.orbitLen : kind === 'wide' ? c.wideLen : kind === 'top' ? c.topLen : kind === 'witness' ? c.witnessLen : 4;
    return clamp(req > 0 && this.postN <= 1 ? req : base, c.shotMin, c.shotMax);
  }

  /** The moment happens: slow motion, then the cut (after the pre-shot has held the impact for a beat). */
  private impactNow(pos: THREE.Vector3 | null, radius: number, light: boolean): void {
    if (this.impactAt >= 0 || this.phase === 'idle') return;
    const sc = this.scene;
    const cfg = this.cfg;
    this.impactAt = this.clock;
    sc.sinceImpact = 0;
    sc.eta = -1;
    if (pos) sc.impact.copy(pos);
    sc.radius = Math.max(sc.radius, radius);
    // a clean landing: a short wide that keeps your car in frame as it drives on
    if (light && this.subjMode === 'car') {
      this.followSubject = true;
      if (this.reqDur <= 0) this.reqDur = 2;
    }
    if (this.gp) this.gp.stage = 'landing';
    if (this.gp && this.gLate) {
      // a giant that landed before this take: straight to the crane-up, no slow motion after the fact
      this.queuePost(false);
      this.phase = 'post';
      this.nextPost();
      return;
    }
    if (this.slowmo && cfg.slowScale < 1) {
      if (light) this.startSlow(Math.max(cfg.slowScale, 0.45), 0.5, 0.5);
      else {
        this.startSlow(cfg.slowScale, cfg.slowHold, cfg.slowOut);
        // the impact frame: the world hangs for a few frames on the flash before it crawls (F08 hit-stop)
        if (cfg.impactFreeze > 0 && this.lastScore >= 1.4) this.ctx.features.slowmo?.hitStop(cfg.impactFreeze);
        this.view?.impact?.();
      }
    }
    this.queuePost(light);
    const k = this.cur?.kind;
    if (this.phase === 'pre' && (k === 'anticipation' || k === 'track' || (k && GIANT_SHOTS.has(k)))) {
      this.phase = 'hold';
      this.holdUntil = this.clock + (light ? 0.6 : this.gp ? cfg.giantHold : cfg.impactHold);
    } else {
      this.phase = 'post';
      this.nextPost();
    }
  }

  private queuePost(light: boolean): void {
    const sc = this.scene;
    const p = this.posts;
    let n = 0;
    const pref = this.prefer && POST_KINDS.has(this.prefer) ? this.prefer : null;
    if (this.gp) p[n++] = 'trunk';
    else if (pref) {
      p[n++] = pref;
      if (pref === 'witness') p[n++] = 'wide';
    } else if (!light && this.witnessRoll()) {
      p[n++] = 'witness';
      p[n++] = 'wide';
    } else if (light || sc.radius >= 60) p[n++] = 'wide';
    else if (this.hadPre) p[n++] = 'orbit';
    else p[n++] = this.lastPost === 'orbit' ? 'wide' : 'orbit';
    // auto: a second angle after the shot (F12's quick replay replaces it once it exists)
    if (this.mode === 'auto' && !light && !this.quickReplay(true) && n < p.length) p[n++] = 'top';
    this.postN = n;
    this.postI = 0;
  }

  private nextPost(): void {
    if (this.postI >= this.postN) {
      if (this.mode === 'auto' && this.impactAt >= 0 && this.quickReplay(false)) {
        this.finish(0);
        return;
      }
      this.finish(this.cfg.blendOut);
      return;
    }
    const k = this.posts[this.postI++];
    this.startShot(k);
    if (k === 'orbit' || k === 'wide') this.lastPost = k;
  }

  /** F12 quick replay (4 s from another angle) when it exists. probe = only ask whether it is there. */
  private quickReplay(probe: boolean): boolean {
    // F12: Replay 2.0's quick auto-edited replay (ground lens on the hit, then top); a plane (classic replay) and a
    // ring with nothing worth it keep the top-down second angle instead
    const r = this.ctx.replay;
    if (typeof r.startAuto !== 'function' || this.ctx.game.mode === 'plane' || !r.canReplay) return false;
    if (probe) return true;
    try {
      return r.startAuto({ seconds: 4, avoid: this.lastPost, at: this.scene.impact }) !== false;
    } catch (err) {
      reportError('[director] quick replay failed', err);
      return false;
    }
  }

  private finish(blendOut: number): void {
    if (this.phase === 'idle') return;
    const kind = this.cur?.kind ?? '';
    this.phase = 'idle';
    this.fol = null;
    const g = this.gp;
    this.gp = null;
    if (g && g.stage !== 'away') g.stage = 'done';
    this.cur = null;
    this.lastEnd = this.clock;
    this.ctx.cameraRig.setOverride?.(null, blendOut);
    this.view?.cinematic(false);
    this.view?.shot(null);
    this.ctx.events.emit('directorShot', { kind, on: false });
  }

  /** While a pre-shot waits: follow the prediction, notice the landing / the crash, give up when nothing comes. */
  private pollImpact(): void {
    if (this.phase !== 'pre') return;
    const { ctx } = this;
    const sc = this.scene;
    const ts = Math.max(0.05, ctx.engine.timeScale);
    const g = this.gp;
    if (g) {
      // W04: restored mid-fall → home; landed (state poll, a missed event) → the impact beat
      if (!g.live) this.finish(this.cfg.blendOut);
      else if (g.landed) this.impactNow(g.impact, sc.radius, false);
      else this.expectAt = this.clock + this.falls.eta(g) / ts;
      return;
    }
    const fol = this.fol;
    if (fol) {
      // G03 WATCH IT: it hit (or is gone) → the impact beat where it was; else keep the lens on the predicted spot
      if (!fol.alive()) {
        this.impactNow(this.readSubject(_p) ? _p : sc.hasSubject ? sc.subject : null, sc.radius, false);
        return;
      }
      const eta = fol.predict(_p);
      if (eta > 0 && Number.isFinite(_p.x + _p.y + _p.z)) {
        sc.impact.copy(_p);
        this.expectAt = this.clock + eta / ts;
      } else this.expectAt = this.clock + 30; // climbing / level: keep following
      return;
    }
    if (this.subjMode === 'car' && this.seqKind === 'jump') {
      const st = ctx.vehicle.state;
      const a = st.airborne3;
      if (!ctx.vehicle.active || st.exploded) {
        this.impactNow(ctx.vehicle.active ? st.position : null, 6, false);
        return;
      }
      if (!a?.active) {
        this.impactNow(st.position, 6, true); // touched down without a stunt verdict: a light landing beat
        return;
      }
      this.expectAt = this.clock + a.predicted / ts;
      this.landingPoint(sc.impact);
    } else if (this.subjMode === 'plane' && this.seqKind === 'homing') {
      if (ctx.planes.crashed || !ctx.planes.active) {
        this.impactNow(this.readSubject(_p) ? _p : null, sc.radius, false);
        return;
      }
      if (this.homingTarget(_p)) {
        sc.impact.copy(_p);
        const ps = ctx.planes.state;
        this.expectAt = this.clock + ps.position.distanceTo(_p) / Math.max(20, ps.velocity.length()) / ts;
      }
    }
  }

  private stepSequence(rdt: number): void {
    const sc = this.scene;
    const cfg = this.cfg;
    if (this.phase === 'pre' && this.gp) {
      // W04 giant: timber ⇄ looking up while it leans, hand back if the landing is far off, the drop-zone lens at the end
      const g = this.gp;
      sc.eta = Math.max(0, this.expectAt - this.clock);
      const k = this.cur?.kind;
      if (k !== 'crown') {
        if (sc.eta <= cfg.giantLand && this.clock - this.shotStart >= 0.8) {
          g.stage = 'landing';
          this.startShot('crown');
        } else if (!this.gForced && this.clock >= this.gIntroEnd && sc.eta > cfg.giantBack) {
          g.stage = 'away';
          this.offerGiant(g);
          this.finish(cfg.blendOut);
          return;
        } else if (this.clock >= this.shotEnd) this.startShot(k === 'timber' ? 'worm' : 'timber');
      } else if (g.t > g.total + 8) {
        // it never came down (stuck on a ridge, unloaded): give the camera back
        this.finish(cfg.blendOut);
        return;
      }
      if ((this.phase as Phase) === 'idle' || !this.cur) return;
      this.out.copy(this.cur.step(this.ctx, sc, rdt));
      return;
    }
    if (this.phase === 'pre') {
      sc.eta = this.expectAt > 0 && (!this.forced || this.fol) ? Math.max(0, this.expectAt - this.clock) : -1;
      if (this.fol) {
        // G03 WATCH IT: flyby passes while it falls, then the lens waiting at the impact for the last seconds
        const k = this.cur?.kind;
        const near = sc.eta > 0 && sc.eta <= Math.max(cfg.antLead, 2);
        if (k !== 'anticipation' && near && this.clock - this.shotStart >= 0.6) this.startShot('anticipation');
        else if (this.cur?.done && k !== 'anticipation') this.startShot(near ? 'anticipation' : 'flyby');
        if (this.clock - this.seqStart > (this.fol.maxSeconds ?? 90) || (k === 'anticipation' && this.clock > this.expectAt + 4)) this.finish(cfg.blendOut);
        if ((this.phase as Phase) === 'idle' || !this.cur) return;
        this.out.copy(this.cur.step(this.ctx, sc, rdt));
        return;
      }
      // a long jump: low track first, then cut to a lens waiting at the landing
      if (this.cur?.kind === 'track' && this.seqKind === 'jump' && !this.landingCut && sc.eta > 0 && sc.eta <= cfg.landLead && this.clock - this.shotStart >= cfg.shotMin) {
        this.landingCut = true;
        this.startShot('anticipation');
      }
      // nothing came (the plane pulled up, a watch ran out, a forced shot ended)
      const end = this.forced ? this.expectAt : this.expectAt + 1.5;
      if ((this.expectAt > 0 && this.clock > end) || this.clock - this.seqStart > PRE_MAX || this.cur?.done) {
        this.finish(cfg.blendOut);
        return;
      }
    } else if (this.phase === 'hold') {
      sc.sinceImpact = this.clock - this.impactAt;
      if (this.clock >= this.holdUntil) {
        this.phase = 'post';
        this.nextPost();
      }
    } else if (this.phase === 'post') {
      if (this.impactAt >= 0) sc.sinceImpact = this.clock - this.impactAt;
      if (this.cur && (this.clock >= this.shotEnd || this.cur.done)) this.nextPost();
    }
    if (this.phase === 'idle' || !this.cur) return;
    this.out.copy(this.cur.step(this.ctx, sc, rdt));
  }

  // ─────────────────────────────── subject ───────────────────────────────
  private bindSubject(c: Cand): void {
    const { ctx } = this;
    const sc = this.scene;
    this.subjObj = null;
    this.subjInit = false;
    if (c.subject) {
      this.subjMode = 'object';
      this.subjObj = c.subject;
      sc.subjectSize = Math.max(2, Math.min(80, c.radius * 0.6));
      sc.flying = true;
    } else if (!c.own) {
      this.subjMode = 'none';
    } else if (ctx.walker.active) {
      this.subjMode = 'walker';
      sc.subjectSize = 1.8;
      sc.flying = false;
    } else if (ctx.game.mode === 'car') {
      this.subjMode = 'car';
      sc.subjectSize = 4.5;
      sc.flying = false;
    } else if (ctx.game.mode === 'plane') {
      this.subjMode = 'plane';
      sc.subjectSize = PLANE_SIZE[String(ctx.planes.state.type)] ?? 18;
      sc.flying = true;
    } else {
      this.subjMode = 'playable';
      sc.subjectSize = 3;
      sc.flying = String(ctx.game.mode) === 'hero' || String(ctx.game.mode) === 'heli' || String(ctx.game.mode) === 'jet';
    }
    sc.hasSubject = this.subjMode !== 'none';
  }

  private readSubject(out: THREE.Vector3): boolean {
    const { ctx } = this;
    switch (this.subjMode) {
      case 'car':
        if (!ctx.vehicle.active) return false;
        out.copy(ctx.vehicle.state.position);
        return true;
      case 'plane': {
        const tg = ctx.planes.cameraTarget?.object;
        if (tg) tg.getWorldPosition(out);
        else if (ctx.planes.active) out.copy(ctx.planes.state.position);
        else return false;
        return true;
      }
      case 'walker': {
        const f = ctx.walker.focus;
        if (!f) return false;
        out.copy(f);
        return true;
      }
      case 'playable': {
        const f = ctx.control.active?.focus;
        if (!f) return false;
        out.copy(f);
        return true;
      }
      case 'object': {
        const o = this.subjObj;
        if (!o || !o.parent) return false;
        o.getWorldPosition(out);
        return true;
      }
      case 'giant':
        if (!this.gp) return false;
        out.copy(this.scene.gTip);
        return true;
      default:
        return false;
    }
  }

  /** Physics velocity of the subject (direction of the line of action), or null. */
  private subjectPhysVel(out: THREE.Vector3): THREE.Vector3 | null {
    const { ctx } = this;
    if (this.subjMode === 'car' && ctx.vehicle.active) return out.copy(ctx.vehicle.state.velocity);
    if (this.subjMode === 'plane' && ctx.planes.active) return out.copy(ctx.planes.state.velocity);
    if (this.subjMode === 'object' && this.fol?.velocity) return this.fol.velocity(out);
    return null;
  }

  /** Subject position (raw) + on-screen velocity per REAL second (smoothed): shots match what you see. */
  private trackSubject(rdt: number): void {
    const sc = this.scene;
    if (this.subjMode === 'none' || !this.readSubject(_raw) || !Number.isFinite(_raw.x + _raw.y + _raw.z)) {
      sc.hasSubject = false;
      return;
    }
    sc.hasSubject = true;
    if (!this.subjInit || rdt <= 1e-4) {
      if (!this.subjInit) {
        sc.subject.copy(_raw);
        // seed the screen velocity from physics (× time scale) so a track starts already moving
        const v = this.subjectPhysVel(_v);
        if (v) sc.subjectVel.copy(v).multiplyScalar(this.ctx.engine.timeScale);
        else sc.subjectVel.set(0, 0, 0);
      }
      this.subjInit = true;
    } else {
      _v.subVectors(_raw, this.prevRaw).divideScalar(rdt);
      // a teleport / respawn jump is not a velocity
      if (_v.lengthSq() < 600 * 600) sc.subjectVel.lerp(_v, 1 - Math.exp(-rdt * 10));
      sc.subject.copy(_raw);
    }
    this.prevRaw.copy(_raw);
  }

  // ─────────────────────────────── witness, slow-mo, lens hits ───────────────────────────────
  /** Crowd-side impact? Remember a bystander's spot (nearest crowd within 160 m, else a city sidewalk). */
  private findWitness(): void {
    const { ctx } = this;
    const sc = this.scene;
    sc.hasWitness = false;
    if (ctx.quality.level === 'low') return;
    let best = 120 + sc.radius;
    const spots = ctx.npcs.crowdSpots?.() ?? null;
    if (spots) {
      for (const s of spots) {
        const d = len2(s.x - sc.impact.x, s.z - sc.impact.z);
        if (d < best) {
          best = d;
          sc.witness.set(s.x, 0, s.z);
          sc.hasWitness = true;
        }
      }
    }
    if (sc.hasWitness) sc.witness.y = groundAt(ctx, sc.witness.x, sc.witness.z);
  }

  private witnessRoll(): boolean {
    return this.scene.hasWitness && this.ctx.quality.level !== 'low' && Math.random() < this.cfg.witnessChance;
  }

  private startSlow(scale: number, hold: number, out: number): void {
    this.slowT = 0;
    this.slowS = clamp(scale, 0.02, 1);
    this.slowH = Math.max(0, hold);
    this.slowO = Math.max(0.01, out);
    this.slowHeld = true;
    this.ctx.game.holdTimeScale(OWNER, this.slowS);
  }

  private stepSlow(rdt: number): void {
    if (this.slowT < 0) return;
    this.slowT += rdt;
    let s = this.slowS;
    if (this.slowT > this.slowH) {
      const u = (this.slowT - this.slowH) / this.slowO;
      if (u >= 1) {
        this.stopSlow();
        return;
      }
      s = this.slowS + (1 - this.slowS) * easeInOutSine(u);
    }
    this.ctx.game.holdTimeScale(OWNER, s);
  }

  private stopSlow(): void {
    if (this.slowHeld) this.ctx.game.holdTimeScale(OWNER, null);
    this.slowHeld = false;
    this.slowT = -1;
  }

  get slowActive(): boolean {
    return this.slowHeld;
  }

  /** Debris or a body flying past the lens (within 3 m, fast): the glass cracks, dirt spatters. 10 Hz, one per sequence. */
  private checkLens(rdt: number): void {
    if (this.lensDone || !this.cur) return;
    this.lensT -= rdt;
    if (this.lensT > 0) return;
    this.lensT = 0.1;
    const world = this.ctx.physics?.world;
    if (!world) return;
    const r = Math.max(0.5, this.cfg.lensHitRadius);
    if (!this.ball || this.ballR !== r) {
      this.ball = new RAPIER.Ball(r);
      this.ballR = r;
    }
    this.lensFound = false;
    try {
      world.intersectionsWithShape(this.out.pos, ROT, this.ball, this.lensCb, undefined, LENS_GROUPS);
    } catch {
      return;
    }
    if (!this.lensFound) return;
    this.lensDone = true;
    this.view?.lensHit();
    this.ctx.cameraRig.shake(0.35, 0.5);
    this.ctx.events.emit('vibrate', { pattern: [25, 40, 60] });
    this.ctx.events.emit('director.lensHit', { position: this.out.pos });
  }

  // ─────────────────────────────── commands (feature) ───────────────────────────────
  /**
   * Force a shot now (`director shot`, `cam director`, the god menu): kind null = the best for the current subject.
   * `at` (LOCAL) = what to frame (default: your subject, or the last big moment of the last 15 s).
   */
  force(kind: ShotKind | null, at: THREE.Vector3 | null, seconds: number, radius?: number): string {
    const why = this.blocked();
    if (why) return `error: the director can't take the camera now (${why})`;
    if (this.phase !== 'idle') this.cancel('force');
    const { ctx } = this;
    let k = kind;
    const air = ctx.game.mode === 'car' && ctx.vehicle.active && !!ctx.vehicle.state.airborne3?.active;
    const flying = ctx.game.mode === 'plane' && ctx.planes.active && !ctx.planes.crashed;
    const recent = this.clock - this.lastMomentAt < 15;
    const moving = ctx.game.mode === 'car' && ctx.vehicle.active && Math.abs(ctx.vehicle.state.speed) > 6;
    if (!k) k = at || recent ? 'orbit' : air || moving ? 'track' : flying ? 'flyby' : 'orbit';
    const needsSubject = k === 'track' || k === 'flyby';
    const pos = _p;
    let R = 8;
    if (at) pos.copy(at);
    else if (!needsSubject && k !== 'anticipation' && this.clock - this.lastMomentAt < 15) {
      pos.copy(this.lastMoment);
      R = this.lastMomentR;
    } else if (k === 'anticipation') {
      // a lens waiting 90 m ahead of you, looking back at you coming
      pos.copy(this.focus).addScaledVector(this.forward(_v), 90);
      pos.y = groundAt(ctx, pos.x, pos.z);
    } else pos.copy(this.focus);
    if (!at && !recent && (k === 'orbit' || k === 'wide' || k === 'top' || k === 'witness')) R = ctx.game.mode === 'plane' ? 25 : 6;
    if (at && radius !== undefined && Number.isFinite(radius) && radius > 0) R = clamp(radius, 4, 400); // U02: the map's ring size
    const own = needsSubject || k === 'anticipation' || (!at && !recent);
    this.followHint = !at && !recent && !needsSubject && k !== 'anticipation';
    const dur = Number.isFinite(seconds) && seconds > 0 ? seconds : -1;
    const c = this.ring[this.ringI];
    this.ringI = (this.ringI + 1) % RING;
    c.live = true;
    c.kind = `shot.${k}`;
    c.score = 99;
    c.pos.copy(pos);
    c.radius = R;
    c.own = own;
    c.subject = null;
    c.eta = -1;
    c.prefer = k;
    c.sideOn = false;
    c.dur = dur;
    c.impact = false;
    c.force = true;
    c.at = this.clock;
    // works with the director off too (it is a command): one take, the mode stays as it is
    this.takeOver(c);
    for (const r of this.ring) r.live = false;
    return `director: ${k}${at ? '' : own ? ' on you' : ' on the last big moment'}${dur > 0 ? ` for ${dur} s` : ''}`;
  }

  /** `director watch`: frame a point and wait for something to happen there (a scripted meteor, a collapse). */
  watch(at: THREE.Vector3, seconds: number, radius = 20): string {
    const why = this.blocked();
    if (why) return `error: the director can't take the camera now (${why})`;
    if (this.phase !== 'idle') this.cancel('force');
    const c = this.ring[this.ringI];
    this.ringI = (this.ringI + 1) % RING;
    c.live = true;
    c.kind = 'watch';
    c.score = 99;
    c.pos.copy(at);
    c.radius = radius;
    c.own = false;
    c.subject = null;
    c.eta = -1;
    c.prefer = 'anticipation';
    c.sideOn = false;
    c.dur = clamp(Number.isFinite(seconds) && seconds > 0 ? seconds : 8, 1.2, 60);
    c.impact = true;
    c.force = true;
    c.at = this.clock;
    this.takeOver(c);
    for (const r of this.ring) r.live = false;
    return `director: watching ${Math.round(at.distanceTo(this.focus))} m away for ${c.dur} s (anything big there gets the slow-mo + cut)`;
  }

  /**
   * G03 WATCH IT: follow a falling subject down to its impact. Flyby passes while it falls (the lens ahead on its
   * path, it roars past), a lens waiting at the predicted impact for the last ~3 s, the hit in slow motion, then
   * orbit / wide. Works with the director off (a take you asked for). Any camera touch hands the camera back.
   */
  follow(f: DirectorFollow): string {
    const why = this.blocked();
    if (why) return `error: the director can't take the camera now (${why})`;
    if (!f?.subject?.parent || !f.alive()) return 'error: nothing to follow (it already hit)';
    if (this.phase !== 'idle') this.cancel('force');
    const ts = Math.max(0.05, this.ctx.engine.timeScale);
    const eta = f.predict(_p);
    if (!(eta > 0) || !Number.isFinite(_p.x + _p.y + _p.z)) f.subject.getWorldPosition(_p);
    const c = this.ring[this.ringI];
    this.ringI = (this.ringI + 1) % RING;
    c.live = true;
    c.kind = f.kind || 'follow';
    c.score = 99;
    c.pos.copy(_p);
    // bindSubject: subject size = radius × 0.6 (a jumbo: 70 m long, a 117 m crash)
    c.radius = clamp(f.size / 0.6, 4, 133);
    c.own = false;
    c.subject = f.subject;
    // unknown (climbing, level): far away → the flyby passes until it starts to fall
    c.eta = eta > 0 ? Math.max(this.cfg.antMin, eta / ts) : 60;
    c.prefer = 'flyby';
    c.sideOn = false;
    c.dur = -1;
    c.impact = true;
    c.force = true;
    c.at = this.clock;
    this.fol = f;
    this.takeOver(c);
    for (const r of this.ring) r.live = false;
    if (this.phase === 'idle') {
      this.fol = null;
      return 'error: no shot to show';
    }
    return `director: following it down${eta > 0 ? ` (impact in ~${Math.round(eta)} s)` : ''} · C / any camera drag hands the camera back`;
  }

  private forward(out: THREE.Vector3): THREE.Vector3 {
    const { ctx } = this;
    if (ctx.game.mode === 'car' && ctx.vehicle.active) out.copy(ctx.vehicle.state.forward);
    else if (ctx.game.mode === 'plane' && ctx.planes.active) out.copy(ctx.planes.state.velocity);
    else ctx.engine.camera.getWorldDirection(out);
    out.y = 0;
    if (out.lengthSq() < 1e-6) out.set(0, 0, 1);
    return out.normalize();
  }

  /** The player's position now (LOCAL; a live reference, copy it). */
  get playerFocus(): THREE.Vector3 {
    return this.focus;
  }
}
