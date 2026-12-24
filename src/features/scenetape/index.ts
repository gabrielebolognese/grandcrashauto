/**
 * FR-0031 · RECORD ONCE, RENDER ANY CAMERA LATER (T2).
 *
 * Recorder.ts writes what the renderer draws once per simulation tick into a replay file ("tape"); Player.ts rebuilds
 * it and renders it again from any camera, at any frame rate and size, without simulating. format.ts = the file.
 * shaderTap.ts keeps the shader sources that material hooks produce (imported first by src/main.ts).
 *
 * For the recorder (public/endpoint/film.mjs): `--tape` records `<name>.replay` next to the take (through
 * `gca.film.tape.arm / begin / settle / end`), `--replay <file>` renders it (`open / cams / frame` behind
 * `gca.film.run({ replay: true })`, `close`).
 * Live: `tape rec 10` keeps the next 10 s in memory, `tape play orbit` shows them again from another camera while the
 * game is frozen, `tape save` downloads the file (film.mjs --replay reads it). God menu World → Camera.
 *
 * FR-0031-b: pictures between two ticks are drawn between them (60 fps replays, `tape speed 0.2` slow motion), the
 * take's picture-in-picture inset and the heat shimmer over blasts are in the replay (the tape records the inset's
 * camera and the hot air per tick: extras.ts), and `cockpit` / `wing` are replay cameras mounted on the recorded body.
 */
import type { CameraOverride, CameraOverridePose, GameContext, HudButtonHandle } from '../../game/contracts';
import { registerFeature, type FeatureSystem } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem } from '../../game/registry';
import { patchHead } from './format';
import { TapePlayer, type ReplayCamInfo, type ReplayInfo } from './Player';
import { TapeRecorder, type TapeBeginOptions, type TapeReport } from './Recorder';

const NAME = 'scenetape';
/** Live tapes: seconds kept at most, bytes kept at most. */
const LIVE_MAX_S = 60;
const LIVE_MAX_BYTES = 900 << 20;
const TICK_S = 1 / 30;

export interface SceneTapeApi {
  /** Before the scene: nothing is culled by hand from now on (a replay camera may look anywhere). */
  arm(on?: boolean): string;
  /** Record from the next tick. `sink` = where records are POSTed. */
  begin(o?: TapeBeginOptions): string;
  /** Records made but not delivered yet are waited for (the film loop calls it between steps). */
  settle(): Promise<void>;
  /** Stop: everything delivered → what was recorded. */
  end(): Promise<TapeReport>;
  readonly recording: boolean;
  /** Replay: open a tape (url of the file, uncompressed stream), take the game's own world out of the picture. */
  open(url: string): Promise<ReplayInfo>;
  /** Replay: the cameras to draw ({ name, spec }), first = the main video. */
  cams(list: { name: string; spec: string }[]): ReplayCamInfo[];
  camNames(): string[];
  /** Replay: film frame i at `fps`, drawn once per camera; shot(name) while its picture is on the canvas. */
  frame(i: number, fps: number, shot: ((name: string) => void) | null, out?: number): Promise<number>;
  /**
   * FR-0031-c · Replay: a render with its own timing (film.mjs --slow): film frame n shows tape second list[n]
   * (rising; slow motion = small steps, drawn between the ticks). The cameras keep the film's clock. null = off.
   */
  warp(list: number[] | null): number;
  /** FR-0031-c · Replay: what is drawn between two ticks: on (everything that moves) · rigid (bodies, crowds, lamps, cameras: no particle places) · off. */
  smooth(mode: string): string;
  /** Replay: points of the take's event log ({ f: film frame, x, y, z ABSOLUTE }) to find in every camera's frame · where they were. */
  marks(list: { f: number; x: number; y: number; z: number }[]): number;
  marked(): { f: number; at: Record<string, [number, number] | null> }[];
  /** Replay: the game's own world back. */
  close(): string;
  readonly replaying: boolean;
}

declare module '../../game/features' {
  interface FeatureMap {
    scenetape: SceneTapeApi;
  }
}

class SceneTape implements FeatureSystem, SceneTapeApi {
  readonly name = NAME;
  private readonly rec: TapeRecorder;
  private readonly player: TapePlayer;
  // live tape
  private liveLeft = 0;
  private liveAcc = 0;
  private liveS = 0;
  private liveChunks: Uint8Array<ArrayBuffer>[] = [];
  private liveReport: TapeReport | null = null;
  // live playback
  private playing = false;
  private playT = 0;
  /** The camera's own clock: it runs on at the end of the tape (an orbit keeps circling the frozen last moment). */
  private camT = 0;
  private speed = 1;
  private atEnd = false;
  private busy = false;
  private readonly through: CameraOverride;
  private lastReport: TapeReport | null = null;

  constructor(private readonly ctx: GameContext) {
    this.rec = new TapeRecorder(ctx);
    this.player = new TapePlayer(ctx);
    this.through = {
      owner: NAME, blendIn: 0, blendOut: 0, shake: false, cancellable: true, rawFov: true,
      pose: (_dt: number, out: CameraOverridePose): boolean => {
        if (!this.playing) return false;
        // (the pose aim() solved, not the camera's: the rig may have written its own pose there since)
        const p = this.player.aimed;
        out.pos.copy(p.pos);
        out.quat.copy(p.quat);
        out.fov = p.fov;
        return true;
      },
      onEnd: (why) => {
        if (why !== 'replaced' && this.playing) this.stopPlay();
      },
    };
  }

  init(): void {
    this.ctx.events.on('filming.reset', () => {
      if (this.player.open) this.close();
      if (this.rec.recording) void this.rec.end();
      this.rec.arm(false);
    });
    // phones (and a mouse): one tap back to the game while a tape plays
    this.backBtn = this.ctx.ui.addButton({
      id: 'scenetape.back', slot: 'context', label: 'BACK TO GAME', icon: '⏹', modes: 'all', priority: 40,
      visible: () => this.playing,
      onPress: () => void this.close(),
    });
  }

  private backBtn: HudButtonHandle | null = null;

  // ── SceneTapeApi: the recorder's side ──
  arm(on = true): string {
    this.rec.arm(on);
    return on ? 'tape: armed (nothing is culled by hand: a replay camera may look anywhere)' : 'tape: off';
  }

  begin(o: TapeBeginOptions = {}): string {
    if (this.player.open) return 'error: a replay is open (tape close)';
    const r = this.rec.begin(o);
    if (!r.startsWith('error')) this.hook(true);
    return r;
  }

  settle(): Promise<void> {
    return this.rec.settle();
  }

  async end(): Promise<TapeReport> {
    this.hook(false);
    const r = await this.rec.end();
    this.lastReport = r;
    return r;
  }

  get recording(): boolean {
    return this.rec.recording;
  }

  private hook(on: boolean): void {
    const e = this.ctx.engine;
    e.onTicked = on ? this.onTick : null;
  }

  /** After every engine tick. Film: each tick is a tape tick. Live: one tape tick per 1/30 s of game time. */
  private readonly onTick = (drawn: boolean): void => {
    const e = this.ctx.engine;
    if (!this.rec.recording) return;
    if (e.filming) {
      this.rec.capture(drawn);
      return;
    }
    if (this.liveLeft <= 0) return;
    const dt = e.realDt * e.timeScale;
    this.liveAcc += dt;
    if (this.liveAcc < TICK_S - 1e-6) return;
    this.liveAcc = Math.min(this.liveAcc - TICK_S, TICK_S);
    this.rec.capture(drawn);
    this.liveS += TICK_S;
    this.liveLeft -= TICK_S;
    if (this.liveLeft <= 0 || this.rec.report.bytes > LIVE_MAX_BYTES || this.rec.report.error) void this.liveEnd();
  };

  // ── SceneTapeApi: the replay side ──
  async open(url: string): Promise<ReplayInfo> {
    if (this.rec.recording) await this.end();
    this.stopPlay();
    const res = await fetch(url, { cache: 'no-store' });
    if (!res.ok || !res.body) throw new Error(`the replay file could not be read (${res.status})`);
    return this.player.load(res.body);
  }

  cams(list: { name: string; spec: string }[]): ReplayCamInfo[] {
    return this.player.setCams(list);
  }

  camNames(): string[] {
    return this.player.camNames();
  }

  frame(i: number, fps: number, shot: ((name: string) => void) | null, out = i): Promise<number> {
    return this.player.frame(i, fps, shot, out);
  }

  warp(list: number[] | null): number {
    return this.player.setWarp(list);
  }

  smooth(mode: string): string {
    const m = mode.toLowerCase();
    this.player.smooth = m !== 'off' && m !== '0';
    this.player.places = m !== 'rigid' && m !== 'bodies';
    return `tape: pictures between two ticks are ${!this.player.smooth ? 'the earlier tick, exactly as recorded' : `drawn between them (what moves: bodies, crowds, lamps, the cameras${this.player.places ? ', particles and trails a system moves itself' : '; particles step with the ticks'})`}`;
  }

  marks(list: { f: number; x: number; y: number; z: number }[]): number {
    return this.player.setMarks(list);
  }

  marked(): { f: number; at: Record<string, [number, number] | null> }[] {
    return this.player.marked().map((m) => ({ f: m.f, at: m.at }));
  }

  close(): string {
    this.stopPlay();
    this.player.close();
    return 'tape: closed, the live world is back';
  }

  get replaying(): boolean {
    return this.player.open;
  }

  // ── live: record a few seconds, look at them again ──
  private liveStart(seconds: number): string {
    if (this.ctx.engine.filming) return 'error: a recorder is filming: use film.mjs --tape';
    if (this.rec.recording) return 'error: a tape is already recording';
    if (this.player.open) this.close();
    // the tape before this one goes first: two of them in memory at once is half a gigabyte
    this.liveChunks = [];
    this.liveS = 0;
    const s = Math.min(LIVE_MAX_S, Math.max(1, seconds || 10));
    const r = this.rec.begin({ ticks: 0, tickS: TICK_S, take: { name: 'live', seconds: s } });
    if (r.startsWith('error')) return r;
    this.liveLeft = s;
    this.liveAcc = TICK_S; // the first tick now
    this.liveS = 0;
    this.liveReport = null;
    this.hook(true);
    this.ctx.events.emit('toast', { text: `⏺ Recording ${s} s of the world…` });
    return `tape: recording the next ${s} s (tape play = watch them from any camera, tape save = the file for film.mjs --replay)`;
  }

  private async liveEnd(): Promise<void> {
    if (this.liveLeft === -1) return;
    this.liveLeft = -1;
    const r = await this.end();
    this.liveChunks = this.rec.chunks().slice();
    // (its head was written before anyone knew how long it would be)
    if (this.liveChunks.length) this.liveChunks[0] = patchHead(this.liveChunks[0], (h) => (h.ticks = r.ticks));
    this.liveReport = r;
    this.ctx.events.emit('toast', { text: r.error ? '⏺ Tape failed' : `⏺ Tape ready: ${this.liveS.toFixed(1)} s, ${Math.round(r.bytes / 1e6)} MB · God menu → World → Camera → Watch the tape` });
  }

  private liveStream(): ReadableStream<Uint8Array> {
    const chunks = this.liveChunks;
    let i = 0;
    return new ReadableStream<Uint8Array>({
      pull(c): void {
        if (i < chunks.length) c.enqueue(chunks[i++]);
        else c.close();
      },
    });
  }

  private async play(spec: string): Promise<string> {
    if (this.ctx.engine.filming) return 'error: a recorder is filming: use film.mjs --replay';
    if (this.rec.recording) await this.liveEnd();
    if (!this.liveChunks.length) return 'error: no tape yet: tape rec 10';
    if (this.opening) return 'error: the tape is still opening';
    this.stopPlay();
    // the game stands still from the first moment: opening a tape takes a few seconds (its shaders compile)
    this.opening = true;
    this.freeze(true);
    let info: ReplayInfo;
    try {
      info = await this.player.load(this.liveStream(), true);
    } finally {
      this.opening = false;
    }
    if (!info.ok) {
      this.freeze(false);
      return 'error: ' + (info.error ?? 'the tape was closed while it opened');
    }
    const r = this.player.setCams([{ name: 'main', spec: spec || 'orbit' }]);
    if (!r[0].ok) {
      this.player.close();
      this.freeze(false);
      return r[0].reply;
    }
    this.playing = true;
    this.playT = this.camT = 0;
    this.atEnd = false;
    this.player.aim(0);
    const rig = this.ctx.cameraRig;
    rig.setOverride?.(this.through);
    return `tape: playing ${info.seconds.toFixed(1)} s from ${r[0].reply} (tape cam <camera> = another angle, tape speed 0.2 = slow motion, tape stop = back to the game)`;
  }

  private opening = false;
  private frozen = false;

  private freeze(on: boolean): void {
    if (this.frozen === on) return;
    this.frozen = on;
    this.ctx.game.holdTimeScale(NAME, on ? 0 : null);
    this.ctx.game.blockInput(NAME, on);
  }

  private stopPlay(): void {
    if (!this.playing) return;
    this.playing = false;
    this.freeze(false);
    const rig = this.ctx.cameraRig;
    if (rig.override === this.through) rig.setOverride?.(null, 0);
    this.player.close();
  }

  /**
   * Live playback: the tape runs on real time (× `tape speed`), drawn between its ticks; the frozen game's own loop
   * draws it, through the camera aim() placed. At the end the last moment stays and the camera's clock runs on.
   */
  uiUpdate(realDt: number): void {
    if (!this.playing || this.busy || !this.player.open) return;
    const info = this.player.info();
    const d = Math.min(0.1, realDt);
    const end = Math.max(0, info.seconds - TICK_S);
    this.playT = Math.min(this.playT + d * this.speed, end);
    this.camT += d * (this.atEnd ? 1 : this.speed);
    if (!this.atEnd && info.ticks > 0 && this.playT >= end) {
      this.atEnd = true;
      this.ctx.events.emit('toast', { text: '⏵ End of the tape · tape play = again · tape cam <camera> = another angle · tape stop = back to the game' });
    }
    // queued commands ("tape play; wait 6; tape cam wing; wait 6; tape stop") run on the tape's real time: game time stands still
    // (real time, not the 0.1 s a slow frame is capped to: at 1 fps a "wait 2" would take 20 s)
    this.ctx.commands?.advance?.(Math.min(1, Math.max(0, realDt)));
    if (!this.playing || !this.player.open) return;
    this.busy = true;
    const camT = this.camT;
    this.player
      .at(this.playT, true)
      .then(() => {
        if (this.playing) this.player.aim(camT);
      })
      .catch((err) => {
        console.error('[scenetape] play', err);
        this.stopPlay();
      })
      .finally(() => {
        this.busy = false;
      });
  }

  private save(): string {
    if (!this.liveChunks.length) return 'error: no tape yet: tape rec 10';
    const blob = new Blob(this.liveChunks, { type: 'application/octet-stream' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `gca-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}.replay`;
    a.click();
    window.setTimeout(() => URL.revokeObjectURL(a.href), 30000);
    return `tape: saved ${a.download} (${Math.round(blob.size / 1e6)} MB): node film.mjs --replay ${a.download} --cams "low: at X Z up 2 look me; ride: track side dist 8"`;
  }

  command(a: string[]): string {
    const w = (a[0] ?? 'status').toLowerCase();
    if (w === 'rec' || w === 'record' || w === 'start') return this.liveStart(Number(a[1]));
    if (w === 'end' || w === 'finish') {
      if (!this.rec.recording) return 'tape: nothing is recording';
      void this.liveEnd();
      return 'tape: stopping';
    }
    if (w === 'play' || w === 'watch' || w === 'replay') {
      void this.play(a.slice(1).join(' ')).then((r) => this.ctx.events.emit('toast', { text: r.startsWith('error') ? '⏵ ' + r : '⏵ Watching the tape' }));
      return 'tape: opening the tape (tape cam <camera> = another angle, tape stop = back to the game)';
    }
    if (w === 'cam' || w === 'camera') {
      if (!this.player.open) return 'error: no tape is playing: tape play';
      const r = this.player.setCams([{ name: 'main', spec: a.slice(1).join(' ') || 'main' }]);
      // the very next picture is from the new camera (not one frame later, through the old pose)
      if (r[0].ok && this.playing) this.player.aim(this.camT);
      return r[0].ok ? `tape: ${r[0].reply}` : r[0].reply;
    }
    if (w === 'stop' || w === 'close' || w === 'off') {
      if (this.rec.recording && !this.ctx.engine.filming) void this.liveEnd();
      return this.close();
    }
    if (w === 'speed' || w === 'slow' || w === 'slowmo') {
      const v = Number(a[1]);
      this.speed = Number.isFinite(v) && v > 0 ? Math.min(4, Math.max(0.02, v)) : w === 'speed' ? 1 : 0.2;
      return `tape: plays at ${this.speed} × (drawn between its ticks: slow motion stays smooth)`;
    }
    if (w === 'smooth' || w === 'blend') return this.smooth(a[1] ?? 'on');
    if (w === 'save' || w === 'download') return this.save();
    if (w === 'arm') return this.arm(a[1] !== 'off');
    if (w === 'status' || w === 'list') {
      const j = this.json();
      return `tape: ${j.recording ? `recording (tick ${j.ticks}, ${j.mb} MB)` : j.replaying ? `playing (tick ${j.tick})` : j.live ? `a ${j.live} s tape is ready (tape play · tape save)` : 'idle'} · tape rec 10 · tape play [camera] · tape cam <camera> · tape speed 0.2 · tape stop · tape save`;
    }
    return `error: unknown "tape ${w}" (tape rec 10 · tape play [camera] · tape cam <camera> · tape speed X · tape smooth on|rigid|off · tape stop · tape save · tape status)`;
  }

  json(): Record<string, unknown> {
    const r = this.rec.report;
    const last = this.lastReport;
    return {
      armed: this.rec.isArmed,
      recording: this.rec.recording,
      ticks: r.ticks,
      mb: Math.round(r.bytes / 1e5) / 10,
      objects: r.objects,
      replaying: this.player.open,
      tick: this.player.tick,
      drawn: this.player.drawn,
      cams: this.player.camNames(),
      playing: this.playing,
      at: Math.round(this.playT * 100) / 100,
      speed: this.speed,
      smooth: !this.player.smooth ? 'off' : this.player.places ? 'on' : 'rigid',
      mixed: this.player.mixed,
      live: this.liveChunks.length ? Math.round(this.liveS * 10) / 10 : 0,
      last: last ? { ticks: last.ticks, mb: Math.round(last.bytes / 1e5) / 10, objects: last.objects, materials: last.materials, textures: last.textures, firstMs: Math.round(last.firstMs), ms: Math.round(last.ms), error: last.error, notes: last.notes } : null,
      error: this.player.error ?? r.error,
    };
  }

  /** God menu. */
  ui(what: 'rec' | 'play' | 'stop' | 'save' | 'slow' | 'pit'): void {
    const r = what === 'rec' ? this.liveStart(10) : what === 'play' ? this.command(['play', 'orbit']) : what === 'save' ? this.save() : what === 'slow' ? this.command(['speed', this.speed < 1 ? '1' : '0.2'])
      : what === 'pit' ? this.command(this.player.open ? ['cam', 'cockpit'] : ['play', 'cockpit']) : this.command(['stop']);
    if (what === 'slow') this.ctx.events.emit('toast', { text: this.speed < 1 ? '⏵ Tape in slow motion (0.2 ×)' : '⏵ Tape at full speed' });
    if (r.startsWith('error')) this.ctx.events.emit('toast', { text: r.replace(/^error: /, '') });
  }

  dispose(): void {
    this.backBtn?.remove();
    this.backBtn = null;
    this.hook(false);
    this.stopPlay();
    this.freeze(false);
    this.player.dispose();
    this.rec.arm(false);
    this.liveChunks = [];
  }
}

let sys: SceneTape | null = null;

registerFeature({
  name: NAME,
  ids: ['FR-0031'],
  // after every camera (multicam 45): the tape's camera of a tick is the one that tick was drawn with
  slot: 'postCamera',
  order: 99,
  create: (ctx) => {
    sys = new SceneTape(ctx);
    ctx.features.scenetape = sys;
    return sys;
  },
});

const DOC =
  'tape rec [seconds] · tape play [camera] · tape cam <camera> · tape speed X · tape stop · tape save · tape status — record the world once, watch it again from any camera. ' +
  'rec keeps the next seconds (10, up to 60) in memory: everything that is drawn, per 1/30 s. play freezes the game and shows the tape from <camera>: ' +
  'main (as it was filmed, with its picture-in-picture inset) · orbit dist 14 up 4 spin 10 · track side|behind|front|left dist 8 up 2 · cockpit · wing (mounted on what you controlled: they roll with it) · ' +
  'at X Z up H look me | look X Z [to X Z up H over S] · fov F · pip / nopip (the inset) · nohaze. … only <name> / without <name> (a layer: things whose material or owner is named like it). speed 0.2 = slow motion (0.02–4; pictures are drawn between the ticks), smooth rigid = no particle places, smooth off = exact ticks. ' +
  'save downloads the .replay file for "film.mjs --replay". Filming: film.mjs --tape writes <name>.replay next to the take, film.mjs --replay <file> renders it again without simulating';

registerAgentCommand('tape', (a) => sys?.command(a) ?? 'error: the tape is not running', DOC, { feature: NAME, aliases: [NAME] });
registerAgentState(NAME, () => sys?.json() ?? null);

registerGodItem({
  id: 'scenetape.rec', tab: 'world', section: 'Camera', label: 'Tape: record the next 10 s', icon: '⏺', feature: NAME, kind: 'button',
  onPress: () => sys?.ui('rec'),
  command: 'tape rec 10',
});
registerGodItem({
  id: 'scenetape.play', tab: 'world', section: 'Camera', label: 'Tape: watch it from an orbit', icon: '⏵', feature: NAME, kind: 'button',
  onPress: () => sys?.ui('play'),
  command: 'tape play orbit',
});
registerGodItem({
  id: 'scenetape.pit', tab: 'world', section: 'Camera', label: 'Tape: watch it from the cockpit', icon: '🎥', feature: NAME, kind: 'button',
  onPress: () => sys?.ui('pit'),
  command: 'tape play cockpit',
});
registerGodItem({
  id: 'scenetape.slow', tab: 'world', section: 'Camera', label: 'Tape: slow motion on / off', icon: '🐌', feature: NAME, kind: 'button',
  onPress: () => sys?.ui('slow'),
  command: 'tape speed 0.2',
});
registerGodItem({
  id: 'scenetape.stop', tab: 'world', section: 'Camera', label: 'Tape: back to the game', icon: '⏹', feature: NAME, kind: 'button',
  onPress: () => sys?.ui('stop'),
  command: 'tape stop',
});
registerGodItem({
  id: 'scenetape.save', tab: 'world', section: 'Camera', label: 'Tape: save the replay file', icon: '💾', feature: NAME, kind: 'button',
  onPress: () => sys?.ui('save'),
  command: 'tape save',
});

registerCodex({
  id: 'FR-0031',
  title: 'Replay tape',
  pitch: 'Record the world once, then watch the very same crash again from any camera: every car, shard and flame where it was.',
  category: 'Camera & time',
  feature: NAME,
  controls: {
    pc: 'Tab → World → Camera → Tape: record the next 10 s · Tape: watch it from an orbit / from the cockpit · Tape: slow motion on / off · Tape: back to the game',
    pad: 'GOD → World → Camera → Tape: record the next 10 s · Tape: watch it from an orbit / from the cockpit · Tape: slow motion on / off · Tape: back to the game',
    phone: '☰ GOD → World → Camera → Tape: record the next 10 s · Tape: watch it from an orbit / from the cockpit · Tape: slow motion on / off · Tape: back to the game',
  },
  tryIt: 'tape rec 6; gas 3; wait 3; explode; wait 4; tape play orbit dist 16 up 5 spin 30; wait 6; tape speed 0.2; tape cam cockpit; wait 6; tape speed 1; tape cam track side dist 9 up 2; wait 6; tape stop',
});
