import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { len2 } from '../../core/math';
import type { PlaneTypeId, TrackedPlane } from '../../plane/types';
import type { BombRun, BombTally } from './Bombs';
import { readOutcome } from './Outcome';

/**
 * Z13 · the film event log (public/endpoint/film.mjs writes it as `<name>.events.json`). While a take records, every
 * visible happening (blasts, bolts, engines, torn parts, breakups, crashes, collapses, fires) becomes one entry tagged
 * with the engine frame it happened in; the recorder's MP4 frame i is the frame rendered by film step i after the
 * shot mark, so `frame = step − markStep − 1` is the first MP4 frame that shows it. Screen positions are projected
 * with the camera of that same frame (uiUpdate runs after the camera). Flags = shots the TikTok channel must never
 * use (an aircraft touching a tower / city building, a person leaving an aircraft, a person hit).
 * Costs nothing while not recording (every handler returns at once).
 */

export interface FilmSubject {
  id: string;
  kind: string;
  model?: string;
  state: 'intact' | 'damaged' | 'burning' | 'broken up' | 'destroyed';
  partsLost: string[];
  hits: number;
  destroyedFrame: number | null;
  /** First frame it was broken up (split, tail / fuselage gone); null = never. */
  brokenUpFrame: number | null;
  firstFrame: number | null;
}

export interface FilmEvent {
  frame: number;
  t: number;
  gameT: number;
  type: string;
  subject: { id: string; kind: string } | null;
  part: string | null;
  where: { x: number; y: number; z: number; screen: [number, number] | null; cams?: Record<string, [number, number] | null> };
  /** Metres from the camera in the frame that first shows it. */
  dist?: number;
  size: number;
  cause: string;
  /** nth event of this type in the take (1-based). */
  count: number;
  /** Running hit count on the subject after this event (hit-like events). */
  hit?: number;
  /** Bomb n of N (bombs command), its round. */
  n?: number;
  N?: number;
  round?: number;
  merged?: boolean;
  /**
   * FR-0034: the event's own cue sound starts in the take's WAV on this very frame: `ignite` = an ignition whoomph
   * (fire_start, engine_fire), `tear` = a metal tear (part_torn_off). Absent = no cue (no sound recorded, out of earshot).
   */
  cue?: FilmCue;
  detail?: Record<string, unknown>;
}

export type FilmCue = 'ignite' | 'tear';

export interface FilmFlag {
  frame: number;
  t: number;
  kind: 'aircraft_structure' | 'person_left_aircraft' | 'person_hit';
  what: string;
  where: { x: number; y: number; z: number; screen: [number, number] | null; cams?: Record<string, [number, number] | null> };
}

interface Pending {
  step: number;
  gameT: number;
  local: THREE.Vector3;
  out: FilmEvent | FilmFlag;
  /** FR-0018: a bomb of the bombs command: never merged with anything (one bomb = one event). */
  bomb?: boolean;
}

/** FR-0018 · `targets[]`: the bombs of one target, counted from the explosion events themselves. */
export interface FilmTarget {
  id: string;
  kind: string;
  /** Bombs the commands asked for on it. */
  asked: number;
  /** Bombs that exploded = its `explosion` events with an `n` (preroll included) = the subject's `hits`. */
  landed: number;
  /** Of these: in the shot / before frame 0. */
  inShot: number;
  preroll: number;
  /** Of these: the fireball merged into a neighbour's (no fireball of its own). */
  merged: number;
  /** asked − landed: still falling when the take ended, or lost. */
  missing: number;
  /** Explosions on it that were no bombs of the command (a burning tank going up …). */
  otherExplosions: number;
  /** First / last bomb in the shot (MP4 frame), null = none in the shot. */
  firstFrame: number | null;
  lastFrame: number | null;
  rounds: { round: number; N: number; landed: number; inShot: number }[];
}

/** The bombs command's bomb (index.ts registers it) and the source of its blasts. */
export const BOMB_ID = 'filming.bomb';
const BOMB_SOURCE = `weapons.${BOMB_ID}`;

const FIGHTERS = new Set<string>(['viper', 'hammerhead', 'wraith']);
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const r1 = (v: number) => Math.round(v * 10) / 10;

function planeKind(type: string): { prefix: string; kind: string } {
  if (FIGHTERS.has(type)) return { prefix: 'jet', kind: 'fighter' };
  if (type === 'bizjet') return { prefix: 'jet', kind: 'business jet' };
  if (type === 'jumbo' || type === 'airliner' || type === 'cargo') return { prefix: 'plane', kind: 'airliner' };
  if (type === 'bomber') return { prefix: 'plane', kind: 'bomber' };
  return { prefix: 'plane', kind: type };
}

export class FilmLog {
  active = false;
  /** Engine frame counter at the shot mark (-1 = not marked yet: everything is preroll). */
  private markStep = -1;
  private fps = 30;
  private events: Pending[] = [];
  private flags: Pending[] = [];
  private preroll: Pending[] = [];
  private unproj: Pending[] = [];
  private subjects = new Map<unknown, FilmSubject>();
  private prefixN = new Map<string, number>();
  private typeN = new Map<string, number>();
  private flagKey = new Map<string, number>();
  /** FR-0034: the engine frame of the last cue of each kind, and whether it was voiced (events of one frame share it). */
  private cueStep: Record<FilmCue, number> = { ignite: -9, tear: -9 };
  private cueOk: Record<FilmCue, boolean> = { ignite: false, tear: false };
  /** FR-0034: cues of that kind in the last quarter second or so (decays): the busier, the quieter the next one. */
  private cueHeat: Record<FilmCue, number> = { ignite: 0, tear: 0 };

  /** The bombs command's round whose target `pos` (LOCAL) is on. */
  private runAt(pos: THREE.Vector3): BombRun | null {
    const off = this.ctx.origin.offset;
    return this.bombs.at(pos.x + off.x, pos.z + off.z);
  }
  private offs: (() => void)[] = [];

  constructor(private ctx: GameContext, private bombs: BombTally) {}

  // ───────────────────────────── recorder API ─────────────────────────────
  begin(fps: number): string {
    this.reset();
    this.fps = fps > 0 ? fps : 30;
    this.active = true;
    if (!this.offs.length) this.subscribe();
    return 'film log: recording';
  }

  /** The next film step renders MP4 frame 0. */
  mark(): number {
    this.flushProjection();
    this.markStep = this.ctx.engine.frame;
    return this.markStep;
  }

  end(): Record<string, unknown> {
    this.flushProjection(true);
    this.active = false;
    this.events.sort((a, b) => a.step - b.step); // lagged ones (lightning flashes) were filed a frame later
    const ev = this.events.map((p) => p.out as FilmEvent);
    // FR-0018: `count` / `counts` from the final events (a merge can rename an event after it was counted)
    const all = this.preroll.sort((a, b) => a.step - b.step).map((p) => p.out as FilmEvent).concat(ev);
    this.typeN.clear();
    for (const e of all) {
      e.count = (this.typeN.get(e.type) ?? 0) + 1;
      this.typeN.set(e.type, e.count);
    }
    let biggest: FilmEvent | null = null;
    // window sums: everything that starts within ±0.5 s (60 bombs landing together outrank one)
    const win = (e: FilmEvent) => {
      let sum = 0;
      for (const q of ev) if (Math.abs(q.t - e.t) <= 0.5 && q.where.screen) sum += q.size;
      return sum;
    };
    // the largest one in frame (off-screen ones only when nothing was in frame); ties → the busier moment
    let best = -1;
    for (const e of ev) {
      if (e.merged || !e.where.screen) continue;
      if (biggest && e.size < biggest.size) continue;
      const w = win(e);
      if (!biggest || e.size > biggest.size || w > best) {
        biggest = e;
        best = w;
      }
    }
    if (!biggest) for (const e of ev) if (!e.merged && (!biggest || e.size > biggest.size)) biggest = e;
    let peak: FilmEvent | null = null;
    let peakSum = 0;
    for (const e of ev) {
      const w = e.where.screen ? win(e) : 0;
      if (w > peakSum) {
        peakSum = w;
        peak = e;
      }
    }
    const subjects = [...this.subjects.values()];
    const out = {
      events: ev,
      prerollEvents: this.preroll.map((p) => p.out),
      subjects,
      targets: this.targets(all),
      biggest: biggest ? { frame: biggest.frame, t: biggest.t, type: biggest.type, size: biggest.size, subject: biggest.subject?.id ?? null } : null,
      peak: peak ? { frame: peak.frame, t: peak.t, sizeWithinHalfSecond: r1(peakSum) } : null,
      flags: this.flags.map((p) => p.out),
      counts: Object.fromEntries(this.typeN),
      outcome: readOutcome(this.ctx), // FR-0027
    };
    return out;
  }

  /** FR-0018: one entry per bombed target, from the events (never a second count that could differ). */
  private targets(all: FilmEvent[]): FilmTarget[] {
    const by = new Map<string, FilmTarget>();
    for (const b of this.bombs.runs) {
      const id = b.subject.id;
      let t = by.get(id);
      if (!t) by.set(id, (t = { id, kind: b.subject.kind, asked: 0, landed: 0, inShot: 0, preroll: 0, merged: 0, missing: 0, otherExplosions: 0, firstFrame: null, lastFrame: null, rounds: [] }));
      t.asked += b.N;
      t.rounds.push({ round: b.round, N: b.N, landed: 0, inShot: 0 });
    }
    for (const e of all) {
      const t = e.subject ? by.get(e.subject.id) : undefined;
      if (!t) continue;
      if (e.n === undefined) {
        if (e.type === 'explosion' || e.type === 'cook_off' || e.type === 'engine_explode') t.otherExplosions++;
        continue;
      }
      const shot = e.frame >= 0;
      t.landed++;
      if (shot) t.inShot++;
      else t.preroll++;
      if (e.merged) t.merged++;
      if (shot) {
        t.firstFrame ??= e.frame;
        t.lastFrame = e.frame;
      }
      const r = t.rounds.find((q) => q.round === e.round);
      if (r) {
        r.landed++;
        if (shot) r.inShot++;
      }
    }
    for (const t of by.values()) t.missing = t.asked - t.landed;
    return [...by.values()];
  }

  reset(): void {
    this.events.length = 0;
    this.flags.length = 0;
    this.preroll.length = 0;
    this.unproj.length = 0;
    this.subjects.clear();
    this.lastBroken = null;
    this.prefixN.clear();
    this.typeN.clear();
    this.flagKey.clear();
    this.cueStep.ignite = this.cueStep.tear = -9;
    this.cueOk.ignite = this.cueOk.tear = false;
    this.cueHeat.ignite = this.cueHeat.tear = 0;
    this.markStep = -1;
    this.bombs.clear(); // their subjects are gone too
  }

  dispose(): void {
    for (const off of this.offs) off();
    this.offs.length = 0;
    this.active = false;
  }

  // ───────────────────────────── subjects ─────────────────────────────
  subject(key: unknown, prefix: string, kind: string, model?: string): FilmSubject {
    let s = this.subjects.get(key);
    if (!s) {
      const n = (this.prefixN.get(prefix) ?? 0) + 1;
      this.prefixN.set(prefix, n);
      s = { id: `${prefix}-${n}`, kind, model, state: 'intact', partsLost: [], hits: 0, destroyedFrame: null, brokenUpFrame: null, firstFrame: null };
      this.subjects.set(key, s);
    }
    return s;
  }

  private planeSubject(tp: TrackedPlane | null | undefined, type?: PlaneTypeId | string | null): FilmSubject | null {
    const t = tp?.type ?? type ?? this.ctx.planes.currentType ?? null;
    if (!t) return null;
    const k = planeKind(t);
    return this.subject(tp ?? `plane:${t}`, k.prefix, k.kind, t);
  }

  /** The player's tracked plane when it is near `p` (LOCAL), else null. */
  private playerPlaneNear(p: THREE.Vector3, r = 80): TrackedPlane | null {
    const tp = this.ctx.planes.currentTracked ?? null;
    if (!tp) return null;
    const root = tp.visual.root;
    root.getWorldPosition(_v);
    return _v.distanceToSquared(p) < r * r ? tp : null;
  }

  /** The last plane subject that broke up (its wreck's cook-offs belong to it). */
  private lastBroken: FilmSubject | null = null;

  private setState(s: FilmSubject | null, st: FilmSubject['state']): void {
    if (!s) return;
    const rank = { intact: 0, damaged: 1, burning: 2, 'broken up': 3, destroyed: 4 } as const;
    if (rank[st] > rank[s.state]) s.state = st;
    if (st === 'destroyed' && s.destroyedFrame === null) s.destroyedFrame = this.frameNow();
    if (st === 'broken up' && s.brokenUpFrame === null) s.brokenUpFrame = this.frameNow();
    if (st === 'broken up' || st === 'destroyed') if (s.kind === 'fighter' || s.model) this.lastBroken = s;
  }

  private frameNow(): number {
    return this.markStep < 0 ? -1 : this.ctx.engine.frame - this.markStep - 1;
  }

  // ───────────────────────────── recording ─────────────────────────────
  add(type: string, pos: THREE.Vector3, o: { subject?: FilmSubject | null; part?: string | null; size: number; cause: string; hit?: boolean; n?: number; N?: number; round?: number; merged?: boolean; detail?: Record<string, unknown>; lag?: number; bomb?: boolean }): FilmEvent | null {
    if (!this.active) return null;
    // lag: steps until it is first drawn (a lightning strike's flash shows the frame after the bolt connects)
    const step = this.ctx.engine.frame + (o.lag ?? 0);
    // the same blast reported twice in one step (fx blast + plane explosion, engine blast + its fireball): merge
    if (!o.bomb && (type === 'explosion' || type === 'engine_explode' || type === 'cook_off')) {
      for (let i = this.unproj.length - 1; i >= 0; i--) {
        const p = this.unproj[i];
        const e = p.out as FilmEvent;
        if (p.bomb || p.step !== step || !('type' in e) || (e.type !== 'explosion' && e.type !== 'engine_explode' && e.type !== 'cook_off')) continue;
        if (p.local.distanceTo(pos) > Math.max(6, o.size * 0.8, e.size * 0.8)) continue;
        if (type === 'engine_explode' || type === 'cook_off') e.type = type;
        if (o.subject && !e.subject) e.subject = { id: o.subject.id, kind: o.subject.kind };
        if (o.subject && o.hit) {
          o.subject.hits++;
          e.hit = o.subject.hits;
          if (o.subject.firstFrame === null) o.subject.firstFrame = Math.max(0, this.frameNow());
        }
        if (o.part && !e.part) e.part = o.part;
        if (o.cause && (e.cause === 'blast' || !e.cause)) e.cause = o.cause;
        e.size = Math.max(e.size, r1(o.size));
        return e;
      }
    }
    if ((type === 'breakup' || type === 'part_torn_off') && o.subject) {
      for (const p of this.unproj) {
        const e = p.out as FilmEvent;
        if (p.step !== step || !('type' in e) || e.subject?.id !== o.subject.id) continue;
        if (e.type !== 'breakup' && e.type !== 'part_torn_off') continue;
        if (o.part && !e.part) e.part = o.part;
        if (o.detail) e.detail = { ...(e.detail ?? {}), ...o.detail };
        if (o.detail && 'what' in o.detail) e.type = type; // the lightning failure names it best
        return e;
      }
    }
    const c = (this.typeN.get(type) ?? 0) + 1;
    this.typeN.set(type, c);
    const s = o.subject ?? null;
    if (s && o.hit) s.hits++;
    if (s && s.firstFrame === null) s.firstFrame = Math.max(0, this.frameNow());
    const off = this.ctx.origin.offset;
    const e: FilmEvent = {
      frame: 0, t: 0, gameT: Math.round(this.ctx.engine.time * 1000) / 1000, type,
      subject: s ? { id: s.id, kind: s.kind } : null,
      part: o.part ?? null,
      where: { x: r1(pos.x + off.x), y: r1(pos.y), z: r1(pos.z + off.z), screen: null },
      size: r1(o.size), cause: o.cause, count: c,
    };
    if (s && o.hit) e.hit = s.hits;
    if (o.n !== undefined) {
      e.n = o.n;
      e.N = o.N;
      e.round = o.round;
    }
    if (o.merged) e.merged = true;
    if (o.detail) e.detail = o.detail;
    const p: Pending = { step, gameT: this.ctx.engine.time, local: pos.clone(), out: e };
    if (o.bomb) p.bomb = true;
    this.unproj.push(p);
    this.cue(e, pos);
    return e;
  }

  /**
   * FR-0034: a fire start / a torn part is HEARD on its frame: one whoomph / one metal tear per kind and frame (events
   * of the same frame share it). One that stands alone plays in full; in a burst each next one is quieter and shorter
   * (a pile-up lights ten fires a second: full ones would be a drum roll over the blasts).
   */
  private cue(e: FilmEvent, pos: THREE.Vector3): void {
    const kind: FilmCue | null = e.type === 'fire_start' || e.type === 'engine_fire' ? 'ignite' : e.type === 'part_torn_off' ? 'tear' : null;
    if (!kind) return;
    const step = this.ctx.engine.frame;
    const last = this.cueStep[kind];
    if (last !== step) {
      // a quarter second of memory: 0.3 s after one cue the next is full again, ten a second settle near a third
      const heat = this.cueHeat[kind] * Math.exp(-Math.max(0, step - last) / (0.25 * this.fps));
      this.cueStep[kind] = step;
      this.cueHeat[kind] = heat + 1;
      this.cueOk[kind] = this.ctx.audio.filmCue?.(kind, pos, e.size, 1 / (1 + 0.6 * heat)) ?? false;
    }
    if (this.cueOk[kind]) e.cue = kind;
  }

  /** FR-0018: bomb `run.landed` of `run.N` exploded at `pos` (LOCAL): one event, on the target it was dropped on. */
  bombLanded(run: BombRun, pos: THREE.Vector3): void {
    if (!this.active) return;
    const step = this.ctx.engine.frame;
    const s = run.subject;
    // its fireball's 'blast' came just before this (same step, same spot); a merged one shows none of its own
    let mine: FilmEvent | null = null;
    let best = 3;
    for (const p of this.unproj) {
      const e = p.out as FilmEvent;
      if (!p.bomb || p.step !== step || e.n !== undefined) continue;
      const d = p.local.distanceTo(pos);
      if (d < best) {
        best = d;
        mine = e;
      }
    }
    if (mine) {
      s.hits++;
      if (s.firstFrame === null) s.firstFrame = Math.max(0, this.frameNow());
      mine.subject = { id: s.id, kind: s.kind };
      mine.cause = run.cause;
      mine.hit = s.hits;
      mine.n = run.landed;
      mine.N = run.N;
      mine.round = run.round;
    } else this.add('explosion', pos, { subject: s, size: 3, cause: run.cause, hit: true, n: run.landed, N: run.N, round: run.round, merged: true, bomb: true });
    this.setState(s, 'damaged');
  }

  flag(kind: FilmFlag['kind'], what: string, pos: THREE.Vector3, key: string, every = 1): void {
    if (!this.active) return;
    const now = this.ctx.engine.time;
    const last = this.flagKey.get(key);
    if (last !== undefined && now - last < every) return;
    this.flagKey.set(key, now);
    const off = this.ctx.origin.offset;
    const f: FilmFlag = { frame: 0, t: 0, kind, what, where: { x: r1(pos.x + off.x), y: r1(pos.y), z: r1(pos.z + off.z), screen: null } };
    this.unproj.push({ step: this.ctx.engine.frame, gameT: now, local: pos.clone(), out: f });
  }

  /** uiUpdate: project this frame's events with this frame's camera, file them as shot / preroll. */
  flushProjection(all = false): void {
    if (!this.unproj.length) return;
    const now = this.ctx.engine.frame;
    const cam = this.ctx.engine.camera;
    cam.updateMatrixWorld();
    const r = this.ctx.engine.renderer.getContext();
    const W = r.drawingBufferWidth, H = r.drawingBufferHeight;
    let keep = 0;
    for (const p of this.unproj) {
      if (!all && p.step > now) {
        this.unproj[keep++] = p; // drawn in a later frame: project it with that frame's camera
        continue;
      }
      const frame = this.markStep < 0 ? -1 : p.step - this.markStep - 1;
      const out = p.out;
      out.frame = frame;
      out.t = Math.round((Math.max(0, frame) / this.fps) * 1000) / 1000;
      if ('type' in out) out.dist = Math.round(cam.position.distanceTo(p.local));
      _v.copy(p.local).project(cam);
      const inFront = _v.z > -1 && _v.z < 1;
      if (inFront && Math.abs(_v.x) <= 1 && Math.abs(_v.y) <= 1) out.where.screen = [Math.round((_v.x * 0.5 + 0.5) * W), Math.round((0.5 - _v.y * 0.5) * H)];
      // T2 hook (FR-0028): the same point in each extra film camera's frame (`cams add …`), null = not in that picture
      const cams = this.ctx.features.multicam?.project(p.local, W, H);
      if (cams) out.where.cams = cams;
      if ('type' in out && out.subject) {
        const s = [...this.subjects.values()].find((q) => q.id === out.subject!.id);
        if (s && s.destroyedFrame !== null && s.destroyedFrame < 0 && frame >= 0) s.destroyedFrame = frame;
        if (s && s.brokenUpFrame !== null && s.brokenUpFrame < 0 && frame >= 0) s.brokenUpFrame = frame;
      }
      if (frame < 0) {
        if ('type' in out) this.preroll.push(p);
        else this.flags.push(p); // a flag in the preroll still taints the take
      } else if ('type' in out) this.events.push(p);
      else this.flags.push(p);
    }
    this.unproj.length = keep;
  }

  /** Per frame while recording: aircraft vs towers / city buildings (the channel's hard no). */
  watch(): void {
    if (!this.active) return;
    const { ctx } = this;
    const tp = ctx.planes.currentTracked ?? null;
    if (!tp) return;
    if (tp.body) tp.visual.root.getWorldPosition(_v);
    else if (ctx.planes.state?.position) _v.copy(ctx.planes.state.position);
    else return;
    const p = _v;
    const reach = 14;
    const off = ctx.origin.offset;
    for (const t of ctx.towers?.pois ?? []) {
      const tpz = t.pose.position;
      const dx = tpz.x - p.x, dz = tpz.z - p.z;
      if (dx * dx + dz * dz > 60 * 60) continue;
      // towers.aimAt = 60 % of the tower's height (fly … target aims there): top ≈ aim / 0.6
      const aim = ctx.towers?.aimAt(tpz.x + off.x, tpz.z + off.z);
      const top = aim !== null && aim !== undefined ? tpz.y + (aim - tpz.y) / 0.6 : tpz.y + 120;
      if (p.y < top + 15) this.flag('aircraft_structure', `aircraft at tower "${t.name}"`, p, `tower:${t.id}`, 5);
    }
    const city = ctx.world.data;
    if (!city || p.y > 400) return;
    for (const b of city.buildings) {
      const dx = Math.abs(p.x - b.x), dz = Math.abs(p.z - b.z);
      const hw = Math.max(b.w, b.d) / 2 + reach;
      if (dx > hw || dz > hw) continue;
      if (p.y > b.y + b.h + reach) continue;
      this.flag('aircraft_structure', 'aircraft at a city building', p, `bld:${b.id}`, 5);
      break;
    }
  }

  // ───────────────────────────── game events ─────────────────────────────
  private subscribe(): void {
    const { ctx } = this;
    const on: typeof ctx.events.on = (type, fn) => {
      const off = ctx.events.on(type, (e) => {
        if (this.active) fn(e);
      });
      this.offs.push(off);
      return off;
    };
    on('blast', (e) => {
      if (e.source === BOMB_SOURCE) {
        // the bombs command: bombLanded (the weaponHit right after) says whose bomb it was
        this.add('explosion', e.position, { size: e.fireball || e.radius, cause: e.source, detail: { tier: e.tier, radius: r1(e.radius) }, bomb: true });
        return;
      }
      const tp = this.playerPlaneNear(e.position, Math.max(30, e.radius));
      this.add('explosion', e.position, { subject: tp ? this.planeSubject(tp) : this.runAt(e.position)?.subject, size: e.fireball || e.radius, cause: e.source || 'blast', detail: { tier: e.tier, radius: r1(e.radius) } });
    });
    on('planeExplosion', (e) => {
      if (e.replay) return;
      const tp = (e.tracked as TrackedPlane | undefined) ?? this.playerPlaneNear(e.position, 120);
      // a wreck's own tracked object (cook-offs after a split) is the plane that broke up, not a new one
      const known = tp && this.subjects.has(tp);
      const s = !known && e.kind === 'secondary' && this.lastBroken ? this.lastBroken : this.planeSubject(tp ?? null);
      const type = e.kind === 'secondary' ? 'cook_off' : e.kind === 'nuke' ? 'nuke' : 'explosion';
      this.add(type, e.position, { subject: s, part: e.kind === 'middle' || e.kind === 'tail' ? e.kind : null, size: e.radius, cause: `plane explosion (${e.kind})`, hit: false });
      if (e.kind === 'total') this.setState(s, 'destroyed');
      else if (e.kind === 'middle' || e.kind === 'tail') this.setState(s, 'broken up');
    });
    // T7 hook (FR-0025): `hit me` = an explosion on the plane you fly, and the part burns from then on
    on('planehit.hit', (e) => {
      const s = this.planeSubject(e.plane);
      this.add('explosion', e.position, { subject: s, part: e.part, size: e.radius, cause: 'hit me', hit: true, detail: { size: e.size, real: e.real } });
      this.setState(s, 'burning');
    });
    on('engineExplode', (e) => {
      if (e.replay) return;
      const s = this.planeSubject(this.playerPlaneNear(e.position, 120), e.type);
      const part = `engine${e.engine}`;
      this.add('engine_explode', e.position, { subject: s, part, size: e.radius, cause: this.cause('engine') });
      this.setState(s, 'burning');
      if (s && !s.partsLost.includes(part)) s.partsLost.push(part);
    });
    on('engineFireSpread', (e) => {
      const s = this.planeSubject(this.playerPlaneNear(e.position, 120));
      this.add('fire_spread', e.position, { subject: s, part: `engine${e.engine}`, size: 4, cause: 'engine fire' });
    });
    on('planes.partDamage', (e) => {
      const s = this.planeSubject(e.plane);
      if (!s) return;
      const src = e.kind === 'electric' ? 'lightning' : e.source || e.kind;
      if (e.what === 'hit') {
        this.setState(s, 'damaged');
        return;
      }
      if (e.what === 'fire') {
        this.add(e.part.startsWith('engine') ? 'engine_fire' : 'fire_start', e.position, { subject: s, part: e.part, size: 5, cause: src });
        this.setState(s, 'burning');
      } else if (e.what === 'torn') {
        this.add('part_torn_off', e.position, { subject: s, part: e.part, size: 4, cause: src });
        if (!s.partsLost.includes(e.part)) s.partsLost.push(e.part);
        this.setState(s, 'damaged');
      } else if (e.what === 'break') {
        this.add('breakup', e.position, { subject: s, part: e.part, size: 10, cause: src });
        if (!s.partsLost.includes(e.part)) s.partsLost.push(e.part);
        this.setState(s, 'broken up');
      } else if (e.what === 'total') {
        this.add('destroyed', e.position, { subject: s, part: null, size: 14, cause: src });
        this.setState(s, 'destroyed');
      }
    });
    on('strike', (e) => {
      const tp = e.target === 'plane' ? this.playerPlaneNear(e.position, 150) : null;
      const s = tp ? this.planeSubject(tp) : null;
      // the bolt's end is where the plane was when the leader started: log where the plane is now
      if (tp) tp.visual.root.getWorldPosition(_w);
      this.add('lightning_strike', tp ? _w : e.position, { lag: 1, subject: s, part: e.part ?? null, size: e.superbolt ? 16 : 8, cause: e.source ? `lightning (${e.source})` : 'lightning', hit: !!s, detail: { target: e.target, superbolt: e.superbolt } });
      if (s) this.setState(s, 'damaged');
    });
    on('stormstrike.failure', (e) => {
      const s = this.planeSubject(e.plane);
      const w = e.what;
      const type = /fire/.test(w) ? 'fire_start' : /split|blown|explosion/.test(w) ? 'breakup' : /off|snapped|torn/.test(w) ? 'part_torn_off' : 'damage';
      this.add(type, e.position, { subject: s, part: e.part, size: type === 'breakup' ? 10 : 4, cause: 'lightning', detail: { what: w } });
      if (s && type !== 'fire_start' && !s.partsLost.includes(e.part)) s.partsLost.push(e.part);
      this.setState(s, type === 'breakup' ? 'broken up' : type === 'fire_start' ? 'burning' : 'damaged');
    });
    on('planeBreak', (e) => {
      const s = this.planeSubject(this.playerPlaneNear(e.position, 150));
      // one piece off = a part torn off (a wing tip, a stabiliser); two or more = the airframe broke up
      const torn = e.pieces <= 1;
      this.add(torn ? 'part_torn_off' : 'breakup', e.position, { subject: s, size: torn ? 4 : 8 + e.pieces, cause: this.cause('breakup'), detail: { pieces: e.pieces } });
      this.setState(s, torn ? 'damaged' : 'broken up');
    });
    on('planeImpact', (e) => {
      if (e.replay || e.outcome === 'landing') return;
      const tp = (e.tracked as TrackedPlane | undefined) ?? this.playerPlaneNear(e.position, 150);
      const s = this.planeSubject(tp ?? null);
      this.add('crash', e.position, { subject: s, size: Math.min(40, 4 + e.normalSpeed / 4), cause: e.outcome, detail: { surface: e.surface, speed: r1(e.normalSpeed) } });
      if (e.outcome !== 'hardLanding' && e.outcome !== 'bellySlide') this.setState(s, 'destroyed');
      if (e.surface === 'building' || e.outcome === 'building') this.flag('aircraft_structure', 'aircraft crashed into a building', e.position, 'crash:building', 5);
    });
    on('partDetached', (e) => this.add('part_torn_off', e.position, { subject: this.subject('car', 'car', 'car'), part: e.part, size: 1.5, cause: 'impact' }));
    on('cookOff', (e) => this.add('cook_off', e.position, { size: 5, cause: 'burning wreck' }));
    on('damage.destroyed', (e) => {
      if (e.kind === 'glass' || e.kind === 'plane') return;
      const big = e.kind === 'building' || e.kind === 'structure' || e.kind === 'wonder';
      const br = this.runAt(e.position);
      if (br) {
        const tgt = br.subject;
        // one of the bombed things died: the target loses it (all of them = the target is destroyed)
        br.destroyed++;
        const part = `${e.kind} ${br.destroyed}`;
        tgt.partsLost.push(part);
        this.add('destroyed', e.position, { subject: tgt, part, size: e.size, cause: e.source || 'damage', detail: { of: br.things } });
        this.setState(tgt, br.destroyed >= br.things ? 'destroyed' : 'damaged');
        return;
      }
      const s = this.subject(`d:${e.kind}:${Math.round(e.position.x)}:${Math.round(e.position.z)}`, e.kind, e.kind);
      this.setState(s, 'destroyed');
      this.add(big ? 'collapse' : 'destroyed', e.position, { subject: s, size: e.size, cause: e.source || 'damage' });
      if (big && /plane|jet|crash|wreck|jumbo|airliner/i.test(e.source)) this.flag('aircraft_structure', `aircraft destroyed a ${e.kind}`, e.position, `dd:${s.id}`, 5);
    });
    // T4 hook (FR-0020): a dam's damage stages before it breaks, and the breach
    on('dams.damage', (e) => {
      const s = this.subject(`dam:${e.id}`, 'dam', 'dam');
      s.hits = e.hits;
      this.add('dam_damage', e.position, { subject: s, size: 8 * e.stage, cause: 'hits', detail: { stage: e.stage, what: e.label, hits: e.hits } });
      this.setState(s, 'damaged');
    });
    on('dams.breach', (e) => {
      const s = this.subject(`dam:${e.id}`, 'dam', 'dam');
      this.add('collapse', e.position, { subject: s, size: e.height, cause: 'dam breach' });
      this.setState(s, 'destroyed');
    });
    on('traffic.carFire', (e) => this.add('fire_start', e.position, { size: 3, cause: 'car fire' }));
    on('wildfire.ignite', (e) => {
      if (this.ctx.engine.camera.position.distanceToSquared(e.position) < 600 * 600) this.add('fire_start', e.position, { subject: this.runAt(e.position)?.subject, size: Math.min(6, Math.max(3, e.radius * 0.5)), cause: e.source || 'wildfire' });
    });
    // people: hit, launched, leaving aircraft
    on('npcHit', (e) => this.flag('person_hit', 'a pedestrian was hit', e.position, 'npcHit', 0.5));
    on('ragdollLaunched', (e) => this.flag('person_hit', `a person was thrown (${e.source})`, e.position, `rag:${e.source}`, 0.5));
    on('reactions.eject', (e) => this.flag('person_left_aircraft', e.player ? 'the pilot ejected' : 'a pilot ejected', e.position, 'eject', 1));
    on('skydive.phase', (e) => {
      if (e.phase === 'exit' || e.phase === 'plane') this.flag('person_left_aircraft', 'someone jumped out of an aircraft', e.position, 'skydive', 1);
    });
    on('controlChanged', (e) => {
      if (e.mode === 'foot' && this.ctx.planes.currentTracked) this.flag('person_left_aircraft', 'the player left the aircraft on foot', this.ctx.engine.camera.position, 'foot', 1);
    });
  }

  /** The newest command line for a cause ("engine 1", "lightning strike plane"), else the fallback. */
  private cause(fallback: string): string {
    return this.lastCommand && this.ctx.engine.time - this.lastCommandT < 0.25 ? this.lastCommand : fallback;
  }

  lastCommand = '';
  lastCommandT = -1;

  noteCommand(cmd: string): void {
    this.lastCommand = cmd;
    this.lastCommandT = this.ctx.engine.time;
  }
}
