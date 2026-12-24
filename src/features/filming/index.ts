/**
 * Z13 · FILMING KIT for unattended video makers (docs/FILMING.md, public/endpoint/film.mjs):
 *  - the take's EVENT LOG (Log.ts): every visible happening with its exact MP4 frame, subjects, the biggest moment and
 *    the never-use flags → the recorder writes `<name>.events.json`;
 *  - the scene's command log (game time, reply, ok) → events.json header and the recorder's `--strict`;
 *  - `bombs N on spawned | at X Z | <place>`: N bombs onto one spot (one round per command, counted exactly;
 *    Bombs.ts, FR-0018: each bomb on its own command's target, `bombs count`, `bombs expect N`);
 *  - seeded takes (`gca.film.seed(n)`, the recorder's `--seed N`; FR-0027: src/core/take.ts, `outcome`);
 *  - FR-0009: undrawn preroll steps (Skip.ts, `--fast-preroll`) and the world reset between takes (Reset.ts, `--batch`);
 *  - FR-0029: the recorder's frame loop in the page (Take.ts, `gca.film.run`): async readback, raw frames, timing by cause.
 * The offline sound render lives in the audio module (Audio.filmAudio*). Live play is untouched: nothing here runs
 * until a recorder (or the bombs command) asks.
 */
import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registerFeature, type FeatureSystem } from '../../game/features';
import { beginTake, endTake, takeArrival, takeCommand, takeTick } from '../../core/take';
import { registerAgentCommand, registerAgentState, registerCodex } from '../../game/registry';
import type { WeaponDef } from '../weapons/types';
import type { Weapons } from '../weapons/Weapons';
import { BombTally, type BombRun } from './Bombs';
import { BOMB_ID, FilmLog } from './Log';
import { outcomeText, readOutcome } from './Outcome';
import { StageReset } from './Reset';
import { Skipper } from './Skip';
import { TakeRunner } from './Take';
import type { FilmCommandRecord, FilmDrainResult, FilmingApi, FilmResetResult, FilmRunOptions, FilmRunResult, FilmSkipResult, FilmTiming } from './types';

const NAME = 'filming';
/** Fast preroll: a teleport's warp lasts this long in game time (what a drawn preroll took: 1.9 s measured). */
const ARRIVAL_S = 2;
/** A bomb that hits nothing goes away after this long. */
const BOMB_LIFE_S = 30;

/** The bombs command's bomb: X01 dropped projectile, a carpet bomb's punch, fireballs merge only within 3 m. */
const FILM_BOMB: WeaponDef = {
  id: BOMB_ID, name: 'Bomb', icon: '💣', hosts: [], category: 'air',
  fire: { mode: 'semi', rate: 1, spreadRad: 0 }, alt: 'none', mag: 1, reloadS: 0,
  projectile: { kind: 'dropped', speed: 1, gravity: 1, drag: 0, life: BOMB_LIFE_S, model: 'bomb', persist: true },
  hit: { kind: 'explosion', radius: 14, impulse: 26000, fx: 'big', dp: 520, merge: 3 },
  color: 0xffc290, sound: 'none', blurb: 'The bombs command (Z13): N bombs onto one spot.',
};

interface Drop {
  at: number;
  ax: number;
  az: number;
  run: BombRun;
}

const _p = new THREE.Vector3();
const _d = new THREE.Vector3(0, -1, 0);

declare module '../../core/events' {
  interface GameEvents {
    /** FR-0027: a seeded take starts (start) or a teleport in it arrived: ambient life may start over the same way. */
    'filming.sync': { start: boolean };
  }
}

class FilmingSystem implements FeatureSystem, FilmingApi {
  readonly name = NAME;
  readonly log: FilmLog;
  readonly tally = new BombTally();
  private readonly skipper: Skipper;
  private readonly stage: StageReset;
  private readonly take: TakeRunner;
  private cmds: FilmCommandRecord[] = [];
  private drops: Drop[] = [];
  private clock = 0;
  private registered = false;
  private offHit: (() => void) | null = null;
  private seeded: number | null = null;
  /** FR-0027: a teleport of the seeded take is loading. */
  private travelling = false;
  /** bombs: release height above the ground (m), downward launch speed (m/s). */
  private height = 120;
  private v0 = 80;

  constructor(private ctx: GameContext) {
    this.log = new FilmLog(ctx, this.tally);
    this.skipper = new Skipper(ctx);
    this.stage = new StageReset(ctx, this.skipper);
    this.take = new TakeRunner(ctx, this.skipper, () => this.cmds);
  }

  init(): void {
    /* nothing until a recorder asks */
  }

  // ── FilmingApi ──
  logBegin(fps: number): string {
    this.cmds.length = 0;
    this.arrivalS = 0;
    this.heldSteps = 0;
    this.counting = false;
    this.take.begin();
    return this.log.begin(fps);
  }
  logMark(): number {
    this.counting = false; // FR-0010: from frame 0 on every step is film
    return this.log.mark();
  }
  logEnd(): Record<string, unknown> {
    return this.log.end();
  }
  noteCommand(cmd: string): void {
    this.log.noteCommand(cmd);
    takeCommand(true);
  }
  onCommand(cmd: string, reply: string, queued: boolean): void {
    takeCommand(false);
    if (!this.log.active) return;
    const r = String(reply ?? '');
    this.cmds.push({ gameT: Math.round(this.ctx.engine.time * 1000) / 1000, cmd, reply: r.length > 400 ? r.slice(0, 400) + '…' : r, ok: !/^\s*error\b/i.test(r), queued });
  }
  commands(): FilmCommandRecord[] {
    return this.cmds.slice();
  }
  seed(n: number | null): number | null {
    const { engine: e, perf, events } = this.ctx;
    if (n === null || !Number.isFinite(n)) {
      if (this.seeded !== null) {
        endTake();
        e.onFilmTick = null;
      }
      this.seeded = null;
      return null;
    }
    this.seeded = n | 0;
    this.travelling = false;
    // FR-0027: the same steps, clock, cars and random numbers whatever the machine did before the scene
    if (!e.filming) e.setFilming(true);
    e.filmAlign();
    beginTake(this.seeded, () => perf.owner);
    e.onFilmTick = this.onTick;
    events.emit('filming.sync', { start: true });
    return this.seeded;
  }
  private readonly onTick = (): void => {
    takeTick();
    const p = this.ctx.features.teleport?.phase;
    const on = p === 'cover' || p === 'stream';
    if (this.travelling && !on) {
      takeArrival();
      this.ctx.events.emit('filming.sync', { start: false });
    }
    this.travelling = on;
  };
  outcome(): string {
    return outcomeText(readOutcome(this.ctx));
  }

  // ── FR-0010 (T5) ──
  heldSteps = 0;
  private counting = false;
  countHeld(on: boolean): boolean {
    this.counting = on;
    return on;
  }
  stepped(): void {
    if (!this.counting || !this.ctx.features.loaded?.holding) return;
    this.heldSteps++;
    this.ctx.audio.filmAudioHold?.();
  }

  // ── FR-0009 ──
  arrivalS = 0;
  skip(n: number, dt: number, budgetMs?: number): Promise<FilmSkipResult> {
    this.arrivalS = ARRIVAL_S;
    return this.skipper.run(n, dt, budgetMs);
  }
  waiting(): number {
    return this.skipper.waiting();
  }
  baseline(): string {
    return this.stage.baseline();
  }
  reset(): Promise<FilmResetResult> {
    this.seed(null);
    this.drops.length = 0;
    this.tally.clear();
    this.arrivalS = 0;
    this.take.release();
    // FR-0029: a take without sound left no sound loops behind: the reset does not have to play them out
    const quiet = !this.take.heard && !this.skipper.heard;
    this.take.heard = this.skipper.heard = false;
    return this.stage.run(this.cmds.map((c) => c.cmd), quiet);
  }

  // ── FR-0029 ──
  caps(): { run: number; raw: boolean } {
    return this.take.caps();
  }
  run(o: FilmRunOptions, state: () => string): Promise<FilmRunResult> {
    return this.take.run(o, state);
  }
  drain(): Promise<FilmDrainResult> {
    return this.take.drain();
  }
  timing(reset = false): FilmTiming {
    return this.take.read(reset);
  }
  step(dt: number, draw = true): void {
    this.take.step(dt, draw);
  }
  sound(): Promise<void> | null {
    return this.take.sound();
  }
  grabbed(readMs: number, encodeMs: number): void {
    const t = this.take.timing;
    t.readMs += readMs;
    t.encodeMs += encodeMs;
    t.grabbed++;
  }

  // ── bombs ──
  bombs(args: string[]): string {
    const { ctx } = this;
    if (args[0] === 'count') return this.tally.count();
    if (args[0] === 'expect') return this.tally.expect(args.slice(1));
    const N = Math.round(Number(args[0]));
    if (!(N >= 1 && N <= 200)) return 'error: bombs <1..200> [on spawned | at X Z | ahead M | <place>] [r R] [over S] — e.g. "bombs 10 on spawned" · bombs count · bombs expect <N>';
    const w = ctx.weapons as Weapons | undefined;
    if (!w) return 'error: the weapon system is off (bombs are X01 projectiles)';
    if (!this.registered) {
      w.registerWeapon(FILM_BOMB);
      this.registered = true;
      this.offHit = ctx.events.on('weaponHit', (e) => {
        if (e.weapon !== BOMB_ID) return;
        const o = this.ctx.origin.offset;
        const run = this.tally.land(e.position.x + o.x, e.position.z + o.z);
        if (run) this.log.bombLanded(run, e.position);
      });
    }
    let rest = args.slice(1);
    const num = (k: string): number | undefined => {
      const i = rest.indexOf(k);
      if (i < 0 || !Number.isFinite(Number(rest[i + 1]))) return undefined;
      const v = Number(rest[i + 1]);
      rest = rest.slice(0, i).concat(rest.slice(i + 2));
      return v;
    };
    let R = num('r');
    let over = num('over');
    const H = num('from') ?? this.height;
    if (rest[0] === 'on') rest = rest.slice(1);
    const off = ctx.origin.offset;
    let cx = 0, cz = 0, name = '', key: unknown = null, spreadR = 0, things = 1;
    if (!rest.length || rest[0] === 'spawned' || rest[0] === 'target') {
      const sp = ctx.features.spawn;
      const log = sp?.log() ?? [];
      const alive = log.filter((e) => e.handle.alive && e.handle.position);
      if (!alive.length) return 'error: nothing spawned to bomb — "spawn chain.dump ahead 60" first, or "bombs 10 at X Z"';
      const batch = alive[alive.length - 1].batch;
      const grp = alive.filter((e) => e.batch === batch);
      for (const e of grp) {
        cx += e.handle.position!.x;
        cz += e.handle.position!.z;
      }
      cx = cx / grp.length + off.x;
      cz = cz / grp.length + off.z;
      for (const e of grp) spreadR = Math.max(spreadR, Math.sqrt((e.handle.position!.x + off.x - cx) ** 2 + (e.handle.position!.z + off.z - cz) ** 2));
      name = grp.length > 1 ? `${grp[0].name} ×${grp.length}` : grp[0].name;
      things = grp.length;
      key = `bombs:${batch ? `b${batch}` : grp[0].seq}`; // the batch: the same target after its first thing died
    } else if (rest[0] === 'at' && Number.isFinite(Number(rest[1])) && Number.isFinite(Number(rest[2]))) {
      cx = Number(rest[1]);
      cz = Number(rest[2]);
      name = `${Math.round(cx)} ${Math.round(cz)}`;
      key = `bombs:${Math.round(cx)}:${Math.round(cz)}`;
    } else if (rest[0] === 'ahead' || rest[0] === 'here') {
      const m = rest[0] === 'here' ? 0 : Number.isFinite(Number(rest[1])) && rest.length > 1 ? Number(rest[1]) : 60;
      const h = ctx.control.handoff();
      cx = h.position.x + Math.sin(h.yaw) * m + off.x;
      cz = h.position.z + Math.cos(h.yaw) * m + off.z;
      name = `${Math.round(cx)} ${Math.round(cz)}`;
      key = `bombs:${Math.round(cx)}:${Math.round(cz)}`;
    } else {
      const t = ctx.commands.findTarget(rest);
      if (!t) return `error: no target "${rest.join(' ')}" (on spawned | at X Z | ahead M | a place)`;
      cx = t.x;
      cz = t.z;
      name = t.name;
      key = `bombs:${t.name}`;
    }
    R ??= Math.max(spreadR + 2, 4 + Math.sqrt(N) * 1.2);
    over ??= N <= 1 ? 0 : Math.min(3, 0.12 * (N - 1));
    // the fall: H = v0·t + g·t²/2 from H m above the ground at the spot
    const g = 9.81;
    const fall = (-this.v0 + Math.sqrt(this.v0 * this.v0 + 2 * g * H)) / g;
    const subject = this.log.subject(key, 'target', name);
    const run = this.tally.start({ N, subject, name, cause: `bombs ${N}`, cx, cz, r: R, things });
    for (let i = 0; i < N; i++) {
      const a = Math.random() * Math.PI * 2;
      const r = R * Math.sqrt(Math.random());
      this.drops.push({ at: this.clock + (N > 1 ? (over * i) / (N - 1) : 0), ax: cx + Math.cos(a) * r, az: cz + Math.sin(a) * r, run });
    }
    this.drops.sort((p, q) => p.at - q.at);
    this.fallH = H;
    return `💣 ${N} bomb${N === 1 ? '' : 's'} on ${name} (${subject.id}, round ${run.round}): first impact in ${fall.toFixed(1)} s, last in ${(fall + over).toFixed(1)} s, within ${Math.round(R)} m`;
  }
  private fallH = 120;

  update(dt: number): void {
    this.clock += dt;
    this.tally.expire(this.clock);
    if (!this.drops.length) return;
    const w = this.ctx.weapons as Weapons | undefined;
    const off = this.ctx.origin.offset;
    while (this.drops.length && this.drops[0].at <= this.clock) {
      const d = this.drops.shift()!;
      if (!w) {
        d.run.lost++;
        continue;
      }
      const lx = d.ax - off.x, lz = d.az - off.z;
      const gy = this.ctx.world.groundHeightAt(lx, lz);
      _p.set(lx, gy + this.fallH, lz);
      if (w.spawnProjectile({ weapon: FILM_BOMB, position: _p, dir: _d, speed: this.v0 }) < 0) d.run.lost++;
      else this.tally.release(d.run, d.ax, d.az, this.clock + BOMB_LIFE_S + 1);
    }
  }

  uiUpdate(): void {
    if (!this.log.active) return;
    this.log.watch();
    if (this.ctx.engine.filmPartial) return; // FR-0008: project with the camera of the sub-tick that is drawn
    this.log.flushProjection();
  }

  dispose(): void {
    this.log.dispose();
    this.offHit?.();
    this.offHit = null;
    this.skipper.dispose();
    this.take.dispose();
    this.seed(null);
    this.drops.length = 0;
  }
}

let sys: FilmingSystem | null = null;
registerFeature({ name: NAME, ids: ['Z13'], slot: 'fx', create: (ctx) => (sys = new FilmingSystem(ctx)) });

registerAgentCommand('bombs', (args) => (sys ? sys.bombs(args) : 'error: filming kit off'),
  'bombs <N> [on spawned | at X Z | ahead M | here | <place>] [r R] [over S] [from H] — N bombs onto one spot (default: the last thing you spawned), falling from H m (120), spread over S s (N ≤ 1: 0, else ≤ 3 s), within R m. Each command = one round; the film log counts bomb n of N on its own target, also when commands overlap (events.json targets[]) · bombs count — landed / asked per target · bombs expect <N> [target-<K> | round <R>] — an error unless exactly N landed',
  { feature: NAME });
registerAgentCommand('filmlog', () => {
  if (!sys) return 'error: filming kit off';
  return sys.log.active ? `recording · ${sys.commands().length} scene commands` : 'idle (the recorder starts it: gca.film.log.begin)';
}, 'filmlog — is the film event log recording (public/endpoint/film.mjs → <name>.events.json)', { feature: NAME });
registerAgentCommand('outcome', () => (sys ? sys.outcome() : 'error: filming kit off'),
  'outcome — what is broken right now: buildings (floors gone), garages / bridges / towers (pieces down), spawned cars (paint, wrecked). The same scene with the same recorder --seed ends the same at 10 fps and at 30 fps; events.json has it as `outcome`', { feature: NAME });
registerAgentState(NAME, () => (sys ? { recording: sys.log.active, commands: sys.commands().length, bombs: sys.tally.summary() } : null));
registerCodex({
  id: 'Z13', title: 'Filming kit (event log, offline sound, bombs)', pitch: 'Every boom on its exact frame, with its own sound.',
  category: 'Debug', feature: NAME, controls: { pc: '-', pad: '-', phone: '-' },
  tryIt: 'car; wait 1; spawn chain.dump ahead 60; wait 1; bombs 10 on spawned; wait 5',
});
