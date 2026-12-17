import * as THREE from 'three';
import { groundAt, type ShotKind } from '../../camera/director/Shots';
import type { CameraOverride, CameraOverridePose, GameContext } from '../../game/contracts';
import { SB } from './config';
import { boardLength, rnd, type Beat, type Board, type StaticCam } from './model';
import type { StoryboardSound } from './Sound';
import type { StoryboardTitles } from './Titles';

const OWNER = 'storyboard';
type Phase = 'idle' | 'setup' | 'count' | 'play' | 'sting';

/** Shots the director plays for a beat camera (the rest are ours: static, worm; chase / hold need no shot). */
const DIRECTOR_SHOTS: Partial<Record<string, ShotKind>> = {
  flyby: 'flyby', orbit: 'orbit', wide: 'wide', top: 'top', witness: 'witness', track: 'track', anticipation: 'anticipation',
};
/** Commands that take a trailing `at X Z` (ABSOLUTE) when the beat has a WHERE and the command none of its own. */
const AT_FAMILIES = new Set([
  'spawn', 'meteor', 'meteors', 'blast', 'tornado', 'damage', 'chaos', 'kit', 'fleet', 'crater', 'glass', 'put', 'gravityzone', 'apocalypse', 'eruption', 'cloudhole', 'char',
]);
const OWN_WHERE = /(^|\s)(at|ahead|here|crosshair|map|on|front|sky)(\s|$)/;
const IMPACT_EVENTS = ['explosion', 'damage.destroyed', 'meteorImpact', 'blast', 'planeImpact', 'planeExplosion', 'giantImpact'];

const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _e = new THREE.Euler(0, 0, 0, 'YXZ');
const _m = new THREE.Matrix4();
const UP = new THREE.Vector3(0, 1, 0);

/** Our own camera for 'static' and 'worm' beats (and the orbit fallback without a director). LOCAL coordinates. */
class BeatCamera implements CameraOverride {
  readonly owner = OWNER;
  blendIn = 0;
  blendOut = 0.6;
  shake = true;
  cancellable = true;
  mode: 'static' | 'worm' | 'orbit' = 'static';
  readonly pos = new THREE.Vector3();
  readonly quat = new THREE.Quaternion();
  readonly target = new THREE.Vector3();
  fov = 55;
  radius = 20;
  t = 0;
  len = 3;
  ang = 0;
  live = false;

  pose(dt: number, out: CameraOverridePose): boolean {
    this.t += dt;
    if (this.t > this.len) return false;
    const p = this.t / Math.max(0.1, this.len);
    if (this.mode === 'static') {
      out.pos.copy(this.pos);
      out.quat.copy(this.quat);
      out.fov = this.fov;
      return true;
    }
    if (this.mode === 'worm') {
      // low lens at the subject's feet, looking up, slowly pushing in
      const d = 1 - 0.14 * p;
      out.pos.set(this.target.x + (this.pos.x - this.target.x) * d, this.pos.y, this.target.z + (this.pos.z - this.target.z) * d);
      _w.set(this.target.x, this.target.y + this.radius * 0.55, this.target.z);
    } else {
      const a = this.ang + p * 0.9;
      const R = Math.max(10, this.radius * 1.6);
      out.pos.set(this.target.x + Math.sin(a) * R, this.target.y + R * 0.45, this.target.z + Math.cos(a) * R);
      _w.copy(this.target);
    }
    _m.lookAt(out.pos, _w, UP);
    out.quat.setFromRotationMatrix(_m);
    out.fov = this.mode === 'worm' ? 68 : 50;
    return true;
  }

  pivot(): THREE.Vector3 | null {
    return this.mode === 'static' ? null : this.target;
  }

  onEnd(): void {
    this.live = false;
  }

  shift(dx: number, dz: number): void {
    this.pos.x -= dx;
    this.pos.z -= dz;
    this.target.x -= dx;
    this.target.z -= dz;
  }
}

/**
 * T2-N06 · Plays a board: setup (G02 teleport behind its warp cover + become + time / weather), the 3-2-1 clapper, then
 * a scheduler on REAL time (a story clock advancing at the active slow-mo factor, so slow beats stretch the film),
 * `ctx.commands.run` per beat with WHERE resolved to ABSOLUTE coords, one camera per beat (director shots through
 * `ctx.director.take`, ours for static / worm), title cards, "wait for impact" gates, the drum riser and the logo sting.
 * Director auto take-overs are suspended while it plays; holds / overrides / the HUD are restored on stop.
 */
export class StoryboardPlayer {
  phase: Phase = 'idle';
  board: Board | null = null;
  take = 1;
  /** Story clock (s). */
  clock = 0;
  /** Index of the next beat to fire. */
  next = 0;
  /** Last fired beat (UI). */
  current = -1;
  private real = 0;
  private phaseT = 0;
  private count = 0;
  private times: number[] = [];
  /** Story-time end + factor of the slow beats in force. */
  private slows: { end: number; s: number }[] = [];
  private held = false;
  /** Impact gate: the clock can't pass gateAt until an impact (or the real deadline). */
  private gateAt = -1;
  private gateDeadline = 0;
  private gateSince = 0;
  private lastImpact = -1;
  /** Anchor of 'ahead N' (ABSOLUTE) + forward (unit). */
  private ax = 0;
  private az = 0;
  private fx = 0;
  private fz = -1;
  private camAt = -1;
  private camBeat = -1;
  private riserOn = false;
  private tickT = 0;
  private setupToken = 0;
  private readonly cam = new BeatCamera();
  private offs: (() => void)[] = [];
  private length = 0;
  log: string[] = [];

  constructor(
    private readonly ctx: GameContext,
    private readonly titles: StoryboardTitles,
    private readonly sound: StoryboardSound,
  ) {
    for (const n of IMPACT_EVENTS) this.offs.push(ctx.events.on(n as 'explosion', () => (this.lastImpact = this.real)));
    // T1 hook (HEALTH-676): the beat camera's cached pos / target must follow a floating-origin shift
    this.offs.push(ctx.events.on('originShift', ({ delta }) => this.cam.shift(delta.x, delta.z)));
  }

  get playing(): boolean {
    return this.phase !== 'idle';
  }

  // ─────────────────────────────── start / stop ───────────────────────────────
  play(board: Board, take: number): string {
    const { ctx } = this;
    if (this.playing) this.stop('restart');
    if (ctx.game.state !== 'driving') {
      if (ctx.game.state === 'paused') ctx.game.resume();
      else if (ctx.game.state === 'title' || ctx.game.state === 'menu') ctx.game.play();
    }
    if (!board.beats.length) return 'error: the board has no beats (storyboard add …)';
    this.board = board;
    this.take = Math.max(1, Math.floor(take));
    this.length = boardLength(board);
    this.clock = 0;
    this.next = 0;
    this.current = -1;
    this.real = 0;
    this.slows.length = 0;
    this.gateAt = -1;
    this.camAt = -1;
    this.log = [];
    // per-take timing jitter (± 0.3 s on beats that jitter), fixed for the whole take
    this.times = board.beats.map((b, i) => (b.jitter ? Math.max(0, b.t + (rnd(this.take, i, 7) * 2 - 1) * 0.3) : b.t));
    ctx.director?.suspend?.(OWNER, true);
    this.titles.setPlaying(true);
    this.phase = 'setup';
    this.phaseT = 0;
    const s = board.setup;
    if (Number.isFinite(s.time)) this.exec(`time ${s.time}`);
    if (s.weather) this.exec(`weather ${s.weather}`);
    const token = ++this.setupToken;
    const done = () => {
      if (token !== this.setupToken || this.phase !== 'setup') return;
      this.anchorNow();
      this.startCount();
    };
    if (Number.isFinite(s.ax) && Number.isFinite(s.az)) {
      // the anchor is the setup point (repeatable), not where the road search put you
      const tp = ctx.features.teleport;
      const as = s.as && s.as !== 'current' ? s.as : undefined;
      const alt = s.alt === 'ground' || s.alt === 'meteor' ? s.alt : s.alt && Number.isFinite(+s.alt) ? +s.alt : undefined;
      if (tp?.teleportTo) {
        tp.teleportTo({ ax: s.ax, az: s.az, name: s.name || this.board.name }, { alt: alt as never, as: as === 'foot' ? undefined : as, asFoot: as === 'foot', heading: s.heading, quiet: true })
          .then(done, done);
        // a teleport that never resolves (busy, refused) must not hang the take
        setTimeout(done, SB.setupTimeout * 1000);
      } else {
        this.exec(`teleport at ${s.ax} ${s.az}${s.alt ? ` alt ${s.alt}` : ''}${as ? ` as ${as}` : ''}${Number.isFinite(s.heading) ? ` heading ${s.heading}` : ''}`);
        setTimeout(done, 2500);
      }
    } else {
      if (s.as) this.exec(`become ${s.as}`);
      setTimeout(done, s.as ? 900 : 60);
    }
    return `board "${board.name}" · take ${this.take} · ${board.beats.length} beats · ${this.length.toFixed(1)} s${Number.isFinite(s.ax) ? ` · setup at ${s.name || `${s.ax} ${s.az}`}` : ''} · Esc / tap = stop`;
  }

  stop(reason = 'stopped'): string {
    if (!this.playing) return 'no board playing';
    const { ctx } = this;
    const was = this.phase;
    this.phase = 'idle';
    this.setupToken++;
    this.releaseHold();
    this.sound.stopRiser();
    this.riserOn = false;
    if (this.cam.live && ctx.cameraRig.override === this.cam) ctx.cameraRig.setOverride?.(null, 0.5);
    this.cam.live = false;
    if (ctx.director?.shot) ctx.director.cancel();
    ctx.director?.suspend?.(OWNER, false);
    this.titles.hideClapper();
    this.titles.setPlaying(false);
    return `board ${reason} (${was}, beat ${this.current + 1}/${this.board?.beats.length ?? 0})`;
  }

  private startCount(): void {
    this.phase = 'count';
    this.phaseT = 0;
    this.count = Math.max(1, Math.round(SB.countdown));
    this.titles.clapper(this.board?.name ?? '', this.take, this.count);
    this.sound.tick(this.count);
  }

  /** Anchor for 'ahead N': the setup point + heading, else where you are now, the way you face. ABSOLUTE. */
  private anchorNow(): void {
    const { ctx } = this;
    const s = this.board?.setup;
    const off = ctx.origin.offset;
    const h = ctx.control.handoff();
    if (s && Number.isFinite(s.ax) && Number.isFinite(s.az)) {
      this.ax = s.ax!;
      this.az = s.az!;
    } else {
      this.ax = h.position.x + off.x;
      this.az = h.position.z + off.z;
    }
    if (s && Number.isFinite(s.heading)) {
      const r = (s.heading! * Math.PI) / 180;
      this.fx = Math.sin(r);
      this.fz = -Math.cos(r);
    } else {
      this.fx = Math.sin(h.yaw);
      this.fz = Math.cos(h.yaw);
    }
  }

  // ─────────────────────────────── per frame (real time) ───────────────────────────────
  update(rdt: number): void {
    if (this.phase === 'idle' || !this.board) return;
    const now = performance.now();
    this.titles.update(now);
    this.real += rdt;
    this.phaseT += rdt;
    if (this.phase === 'setup') {
      if (this.phaseT > SB.setupTimeout + 1) {
        this.anchorNow();
        this.startCount();
      }
      return;
    }
    if (this.phase === 'count') {
      const n = Math.max(1, Math.round(SB.countdown)) - Math.floor(this.phaseT / 0.75);
      if (n !== this.count) {
        this.count = n;
        this.titles.clapper(this.board.name, this.take, n);
        if (n > 0) this.sound.tick(n);
        else this.sound.clap();
      }
      if (this.phaseT >= Math.max(1, Math.round(SB.countdown)) * 0.75 + 0.35) {
        this.titles.hideClapper();
        this.phase = 'play';
        this.phaseT = 0;
      }
      return;
    }
    if (this.phase === 'sting') {
      if (this.phaseT > SB.stingSeconds) this.stop('finished');
      return;
    }
    // play
    let s = 1;
    for (let i = this.slows.length - 1; i >= 0; i--) {
      if (this.clock >= this.slows[i].end) this.slows.splice(i, 1);
      else if (this.slows[i].s < s) s = this.slows[i].s;
    }
    this.applyHold(s);
    let adv = rdt * s;
    if (this.gateAt >= 0) {
      const hit = this.lastImpact > this.gateSince;
      if (hit || this.real > this.gateDeadline) {
        if (hit) this.clock = Math.max(this.clock, this.gateAt); // the impact starts the next beat now
        this.gateAt = -1;
      } else if (this.clock + adv > this.gateAt - 0.001) adv = Math.max(0, this.gateAt - 0.001 - this.clock);
    }
    this.clock += adv;
    const beats = this.board.beats;
    while (this.next < beats.length && this.times[this.next] <= this.clock) this.fire(this.next++);
    if (this.camAt >= 0 && this.real >= this.camAt) {
      this.camAt = -1;
      this.shoot(this.camBeat);
    }
    // the riser builds over the last stretch before the final beat
    if (!this.riserOn && this.length - this.clock <= SB.riserSeconds && this.length > SB.riserSeconds + 2) {
      this.riserOn = true;
      this.sound.riser(Math.max(1, (this.length - this.clock) / Math.max(0.05, s)));
    }
    this.tickT -= rdt;
    if (this.tickT <= 0) {
      this.tickT = 0.25;
      this.titles.setTicker(`🎬 ${this.board.name} · ${Math.min(this.clock, this.length).toFixed(1)} / ${this.length.toFixed(1)} s${this.gateAt >= 0 ? ' · waiting for impact' : ''}`);
    }
    if (this.next >= beats.length && this.clock >= this.length && this.gateAt < 0) {
      this.phase = 'sting';
      this.phaseT = 0;
      this.releaseHold();
      this.titles.hideTitle();
      this.titles.setTicker('');
      this.titles.showSting(this.board.name);
      this.sound.sting();
    }
  }

  private applyHold(s: number): void {
    if (s < 0.999) {
      this.ctx.game.holdTimeScale(OWNER, s);
      this.held = true;
    } else this.releaseHold();
  }

  private releaseHold(): void {
    if (!this.held) return;
    this.held = false;
    this.ctx.game.holdTimeScale(OWNER, null);
  }

  // ─────────────────────────────── beats ───────────────────────────────
  /** WHERE of beat i for this take: ABSOLUTE x / z, or null (the command places itself / the camera films you). */
  whereOf(b: Beat, i: number): { x: number; z: number } | null {
    const w = b.where;
    let x = NaN;
    let z = NaN;
    if (w.k === 'at') {
      x = w.ax;
      z = w.az;
    } else if (w.k === 'ahead') {
      x = this.ax + this.fx * w.d;
      z = this.az + this.fz * w.d;
    } else if (w.k === 'place') {
      if (w.q === '@here') {
        x = this.ax;
        z = this.az;
      } else {
        const t = this.ctx.commands.findTarget(w.q.split(/\s+/));
        if (t) {
          x = t.x;
          z = t.z;
        }
      }
    }
    if (!Number.isFinite(x) || !Number.isFinite(z)) return null;
    if (b.jitter) {
      const a = rnd(this.take, i, 1) * Math.PI * 2;
      const r = rnd(this.take, i, 2) * b.jitter;
      x += Math.cos(a) * r;
      z += Math.sin(a) * r;
    }
    return { x: Math.round(x), z: Math.round(z) };
  }

  /** The command line of a beat with its WHERE filled in. */
  commandOf(b: Beat, at: { x: number; z: number } | null): string {
    let c = b.cmd.trim();
    if (!c) return '';
    if (at) {
      const had = /\{(at|x|z|xz)\}/.test(c);
      c = c.replace(/\{at\}/g, `at ${at.x} ${at.z}`).replace(/\{xz\}/g, `${at.x} ${at.z}`).replace(/\{x\}/g, String(at.x)).replace(/\{z\}/g, String(at.z));
      if (!had) {
        // each ;-separated part of an at-family without a placement of its own gets the WHERE
        c = c
          .split(';')
          .map((part) => {
            const p = part.trim();
            const first = p.split(/\s+/)[0]?.toLowerCase() ?? '';
            return AT_FAMILIES.has(first) && !OWN_WHERE.test(p.toLowerCase()) ? `${p} at ${at.x} ${at.z}` : p;
          })
          .join('; ');
      }
    } else c = c.replace(/\{at\}/g, 'ahead 200').replace(/\{xz\}|\{x\}|\{z\}/g, '0');
    return c;
  }

  private fire(i: number): void {
    const b = this.board!.beats[i];
    this.current = i;
    const at = this.whereOf(b, i);
    const cmd = this.commandOf(b, at);
    if (cmd) {
      const rep = this.run(cmd);
      this.log.push(`${b.t.toFixed(1)} s · ${cmd} → ${rep.split('\n')[0]}`);
    }
    if (b.title) {
      this.titles.showTitle(b.title, b.style ?? 'trailer', b.dur / (b.slow ?? 1), performance.now());
      this.sound.hit(1.4, 0.4);
    }
    if (b.slow && b.slow < 1) this.slows.push({ end: b.t + b.dur, s: b.slow });
    if (b.impact && i + 1 < this.board!.beats.length) {
      this.gateAt = this.times[i + 1];
      this.gateSince = this.real;
      this.gateDeadline = this.real + b.dur / (b.slow ?? 1) + 5;
    }
    if (b.cam !== 'hold') {
      // a beat later in real time: a become / spawn / teleport of this beat exists by then
      this.camAt = this.real + (cmd ? SB.camDelay : 0);
      this.camBeat = i;
    }
  }

  private run(cmd: string): string {
    try {
      return this.ctx.commands.run(cmd);
    } catch (err) {
      return `error: ${(err as Error)?.message ?? err}`;
    }
  }

  private exec(cmd: string): string {
    try {
      return this.ctx.commands.exec(cmd);
    } catch (err) {
      return `error: ${(err as Error)?.message ?? err}`;
    }
  }

  /** Radius to frame a beat's moment (m): the beat's own, else guessed from the command. */
  private radiusOf(b: Beat): number {
    if (b.r) return b.r;
    const c = b.cmd.toLowerCase();
    if (/nuke|extinction|apocalypse|monster/.test(c)) return 260;
    if (/meteor|giant|tornado|eruption|collapse|jumbo/.test(c)) return 90;
    if (/blast huge|damage blast|shower|airliner/.test(c)) return 60;
    if (/blast|crater|lightning/.test(c)) return 30;
    return 18;
  }

  private shoot(i: number): void {
    const { ctx } = this;
    const b = this.board?.beats[i];
    if (!b || this.phase !== 'play') return;
    const at = this.whereOf(b, i);
    const off = ctx.origin.offset;
    const secs = Math.max(1.2, (b.dur / (b.slow ?? 1)) * 1.05);
    if (b.cam === 'chase') {
      this.endOwnCam();
      if (ctx.director?.shot) ctx.director.cancel();
      return;
    }
    if (b.cam === 'static' && b.pose) {
      this.ownCam('static', b.pose, null, 0, secs);
      return;
    }
    let local: THREE.Vector3 | null = null;
    if (at) {
      const lx = at.x - off.x;
      const lz = at.z - off.z;
      const aim = ctx.commands.aimAt(at.x, at.z);
      local = _v.set(lx, aim !== null && Number.isFinite(aim) ? aim : groundAt(ctx, lx, lz), lz);
    }
    const R = this.radiusOf(b);
    if (b.cam === 'worm' || b.cam === 'static') {
      if (!local) {
        const h = ctx.control.handoff();
        local = _v.copy(h.position);
      }
      this.ownCam('worm', null, local, R, secs);
      return;
    }
    const kind = b.cam === 'auto' ? null : (DIRECTOR_SHOTS[b.cam] ?? null);
    const d = ctx.director;
    if (d?.take) {
      this.endOwnCam();
      const rep = d.take(kind, local, secs, R);
      if (!rep.startsWith('error')) return;
      this.log.push(`camera ${b.cam}: ${rep}`);
    }
    // no director (or it refused): our orbit on the point
    if (local) this.ownCam('orbit', null, local, R, secs);
  }

  private ownCam(mode: 'static' | 'worm' | 'orbit', pose: StaticCam | null, at: THREE.Vector3 | null, R: number, secs: number): void {
    const { ctx } = this;
    if (!ctx.cameraRig.setOverride) return;
    if (ctx.director?.shot) ctx.director.cancel();
    const c = this.cam;
    const off = ctx.origin.offset;
    c.mode = mode;
    c.t = 0;
    c.len = secs;
    c.radius = Math.max(4, R);
    if (pose) {
      c.pos.set(pose.ax - off.x, pose.y, pose.az - off.z);
      _e.set(pose.pitch, pose.yaw, 0, 'YXZ');
      c.quat.setFromEuler(_e);
      c.fov = pose.fov;
    } else if (at) {
      c.target.copy(at);
      const cam = ctx.engine.camera.position;
      // lens on our side of the subject (the 180° rule with the shot before)
      let dx = cam.x - at.x;
      let dz = cam.z - at.z;
      const L = Math.sqrt(dx * dx + dz * dz) || 1;
      dx /= L;
      dz /= L;
      const D = mode === 'worm' ? Math.min(60, 6 + c.radius * 0.35) : c.radius * 1.6;
      const px = at.x + dx * D;
      const pz = at.z + dz * D;
      c.pos.set(px, groundAt(ctx, px, pz) + 0.7, pz);
      c.ang = Math.atan2(dx, dz);
    }
    c.live = true;
    ctx.cameraRig.setOverride(c, c.blendOut);
  }

  private endOwnCam(): void {
    if (!this.cam.live) return;
    this.cam.live = false;
    if (this.ctx.cameraRig.override === this.cam) this.ctx.cameraRig.setOverride?.(null, 0);
  }

  /** The camera pose now as a static camera (ABSOLUTE). */
  captureCam(): StaticCam {
    const { ctx } = this;
    const c = ctx.engine.camera;
    const off = ctx.origin.offset;
    _e.setFromQuaternion(c.quaternion, 'YXZ');
    return { ax: c.position.x + off.x, y: c.position.y, az: c.position.z + off.z, yaw: _e.y, pitch: _e.x, fov: (c as THREE.PerspectiveCamera).fov ?? 55 };
  }

  dispose(): void {
    if (this.playing) this.stop('unloaded');
    for (const o of this.offs) o();
    this.offs = [];
  }
}
