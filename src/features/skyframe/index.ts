/**
 * FR-0016 · FORMATION FRAMING (T2): `camera frame jets [fill 0.5] [side|chase|below|…]`. A camera that keeps a group of
 * aircraft at a chosen share of the frame and flies with it. Frame.ts = the camera (F03 override), config.ts = tunables;
 * here: the command (`camframe`, also as `camera frame` through the director's `cam`), god menu, Codex, agent state.
 */
import type { GameContext } from '../../game/contracts';
import { registerFeature, type FeatureSystem } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem } from '../../game/registry';
import { ALL_PLANE_TYPES, type PlaneTypeId } from '../../plane/types';
import './config';
import { FRAME_ANGLES, SkyFrame, type FrameAngle, type FrameShot, type FrameWant } from './Frame';

const NAME = 'skyframe';

export interface SkyFrameApi {
  readonly active: boolean;
  /** `camera frame …` (words after "frame"). Report text ("error: …"). FR-0028: `on` = a SkyFrame of your own. */
  command(args: string[], on?: SkyFrame): string;
  stop(): void;
}

declare module '../../game/features' {
  interface FeatureMap {
    skyframe: SkyFrameApi;
  }
}

/** Real seconds a shot waits for a formation that was called but isn't in the sky yet. */
const WAIT_S = 6;

const ANGLE_WORDS: Record<string, FrameAngle> = {
  right: 'side', behind: 'chase', back: 'chase', rear: 'chase', under: 'below', beneath: 'below', ahead: 'front', head: 'front', top: 'above', over: 'above',
  here: 'zoom', ground: 'zoom', lens: 'zoom',
};
/** Any aircraft (the default): names a group, changes nothing else. */
const ANY_WORDS = new Set(['planes', 'plane', 'aircraft', 'nearest', 'all']);
for (const a of FRAME_ANGLES) ANGLE_WORDS[a] = a;

class SkyFrameFeature implements FeatureSystem, SkyFrameApi {
  readonly name = NAME;
  readonly cam: SkyFrame;
  private waiting: { want: FrameWant; shot: FrameShot; t: number } | null = null;
  private offs: (() => void)[] = [];

  constructor(readonly ctx: GameContext) {
    this.cam = new SkyFrame(ctx);
  }

  init(): void {
    this.offs.push(this.ctx.events.on('filming.reset', () => this.stop()));
  }

  get active(): boolean {
    return this.cam.active;
  }

  update(): void {
    const w = this.waiting;
    if (!w) return;
    w.t -= this.ctx.engine.realDt;
    if (!this.cam.start(w.want, w.shot) || w.t <= 0) this.waiting = null;
  }

  stop(): void {
    this.waiting = null;
    this.cam.stop();
  }

  dispose(): void {
    this.stop();
    for (const o of this.offs) o();
    this.offs.length = 0;
  }

  /** God menu: the nearest group of anything that flies (jets first when a scene sent some). */
  ui(angle: FrameAngle | 'off'): void {
    if (angle === 'off') return this.stop();
    const keep = this.cam.active;
    const err = this.cam.start(keep ? null : { what: 'planes', n: 0 }, { angle, over: keep ? 1.2 : 0 });
    this.ctx.events.emit('toast', { text: err ? `⚠ ${err.split(' (')[0]}` : '🎯 Framing the formation · C = your camera', ms: 2200 });
  }

  /** God menu: a slow orbit of the plane you fly. */
  mine(on: boolean): void {
    if (!on) return this.stop();
    const err = this.cam.start({ what: 'planes', n: 0, me: 'only' }, { angle: 'side', fill: 0.6, spin: 6 });
    this.ctx.events.emit('toast', { text: err ? '⚠ Fly a plane first' : '🎯 Framing your plane · C = your camera', ms: 2200 });
  }

  /** FR-0028: `on` = another SkyFrame than the game camera's (an extra film camera: its owner keeps it off the rig). */
  command(args: string[], on?: SkyFrame): string {
    const cam = on ?? this.cam;
    const own = cam === this.cam;
    const w = args.map((a) => a.toLowerCase());
    if (w[0] === 'off' || w[0] === 'stop') {
      const was = cam.active || (own && this.waiting);
      if (own) this.stop();
      else cam.stop();
      return was ? 'camera frame: off, the game camera is back' : 'camera frame: was off';
    }
    if (w[0] === 'status') return `camera frame: ${this.line(cam)}`;
    const shot: FrameShot = {};
    const want: FrameWant = { what: 'planes', n: 0 };
    let named = false;
    const ids: number[] = [];
    for (let i = 0; i < w.length; i++) {
      const k = w[i];
      const next = parseFloat(w[i + 1] ?? '');
      const numbered = Number.isFinite(next);
      if (k === 'fill' || k === 'fov' || k === 'az' || k === 'up' || k === 'spin' || (k === 'over' && numbered)) {
        if (!numbered) return `error: camera frame: ${k} needs a number`;
        i++;
        // fill 50 and fill 50% mean 0.5
        if (k === 'fill') shot.fill = next > 1 ? next / 100 : next;
        else shot[k] = next;
        continue;
      }
      const angle = ANGLE_WORDS[k];
      if (angle) {
        shot.angle = angle;
        continue;
      }
      if (/^#\d+$/.test(k)) {
        ids.push(parseInt(k.slice(1), 10));
        continue;
      }
      if (/^\d+$/.test(k)) {
        want.n = Math.max(1, Math.min(40, parseInt(k, 10)));
        named = true;
        continue;
      }
      // FR-0024: "me" = the plane you fly and nothing else; "us" / "with me" = you and those flying with you
      if (k === 'me' || k === 'mine' || k === 'my') want.me = w[i - 1] === 'with' || want.me === 'with' ? 'with' : 'only';
      else if (k === 'us') want.me = 'with';
      else if (k === 'jets' || k === 'jet' || k === 'fighters' || k === 'fighter') want.what = 'jets';
      else if (k === 'formation' || k === 'group') want.what = 'formation';
      else {
        const t = (ALL_PLANE_TYPES as readonly string[]).find((x) => x === k || `${x}s` === k);
        if (!t && !ANY_WORDS.has(k)) {
          if (k === 'the' || k === 'with' || k === 'and' || k === 'on') continue;
          return `error: camera frame: "${k}"? (${DOC.split(' — ')[0]})`;
        }
        if (t) {
          want.what = 'type';
          want.type = t as PlaneTypeId;
        }
      }
      named = true;
    }
    if (ids.length) {
      want.what = 'ids';
      want.ids = ids;
      named = true;
    }
    if (own) this.waiting = null;
    const err = cam.start(named || !cam.active ? want : null, shot);
    if (err) {
      const f = this.ctx.features.formation;
      if (own && want.what !== 'ids' && !want.me && f?.pending) {
        this.waiting = { want, shot, t: WAIT_S };
        return 'camera frame: the formation is on its way, the camera takes it as soon as it is in the sky';
      }
      return `error: ${err}`;
    }
    return `camera frame: ${this.line(cam)}`;
  }

  private line(c: SkyFrame = this.cam): string {
    if (!c.active) return c === this.cam && this.waiting ? 'waiting for the formation' : 'off';
    const pc = (v: number) => `${Math.round(v * 1000) / 10} %`;
    const small = c.shownEach < 0.03 && c.count > 1;
    return (
      `${c.mine ? 'your own plane' : `${c.count} aircraft`}, ${c.angle}, filling ${pc(c.goalFill)} of the frame, ${Math.round(c.distance)} m away, lens ${Math.round(c.lensDeg * 10) / 10}°, ` +
      `each ≈ ${pc(c.shownEach)} of the width${small ? ' (small: they fly far apart; fewer of them, "side", or a higher fill makes them bigger)' : ''}`
    );
  }

  json(): Record<string, unknown> {
    const c = this.cam;
    if (!c.active) return { on: false, waiting: !!this.waiting };
    const r3 = (v: number) => Math.round(v * 1000) / 1000;
    return {
      on: true, angle: c.angle, count: c.count, mine: c.mine, fill: c.goalFill, shown: r3(c.shownFill), each: r3(c.shownEach),
      dist: Math.round(c.distance), fov: Math.round(c.lensDeg * 10) / 10, radius: Math.round(c.radius),
    };
  }
}

let sys: SkyFrameFeature | null = null;

registerFeature({
  name: NAME,
  ids: ['FR-0016'],
  slot: 'postCamera',
  order: 41,
  create: (ctx) => {
    sys = new SkyFrameFeature(ctx);
    ctx.features.skyframe = sys;
    return sys;
  },
});

const DOC =
  'camframe [jets | planes | formation | <type> | #id …] [n] [side|left|chase|below|front|above|zoom] [fill 0.5] [fov 40] [up deg] [az deg] [spin deg/s] [me | us] [over s] · camframe off · camframe status — ' +
  'the camera flies with a group of aircraft and keeps it at that share of the frame from the first frame on (also: camera frame …). A number = the n nearest; me = only the plane you fly, us = you and the planes flying with you; zoom = the camera stays put and the lens does it; ' +
  'without a group: change the shot you have (camera frame fill 0.8 over 4)';

registerAgentCommand('camframe', (a) => sys?.command(a) ?? 'error: the framing camera is not running', DOC, { feature: NAME, aliases: [NAME] });
registerAgentState(NAME, () => sys?.json() ?? null);

registerGodItem({
  id: 'skyframe.shot', tab: 'world', section: 'Camera', label: 'Frame the formation (planes near you)', icon: '✈️', feature: NAME, kind: 'choice',
  options: [
    { value: 'off', label: 'Off' }, { value: 'side', label: 'Side' }, { value: 'chase', label: 'Behind' }, { value: 'below', label: 'Below' },
    { value: 'front', label: 'Front' }, { value: 'above', label: 'Above' }, { value: 'zoom', label: 'Long lens' },
  ],
  get: () => (sys?.cam.active ? sys.cam.angle : 'off'),
  set: (v) => sys?.ui(v as FrameAngle | 'off'),
  command: 'camera frame jets side',
});

registerGodItem({
  id: 'skyframe.me', tab: 'world', section: 'Camera', label: 'Orbit my plane (cinematic)', icon: '🛩️', feature: NAME, kind: 'toggle',
  get: () => !!sys?.cam.active && sys.cam.mine,
  set: (on) => sys?.mine(!!on),
  command: 'camera frame me side fill 0.6 spin 6',
});

registerCodex({
  id: 'FR-0016',
  title: 'Formation camera',
  pitch: 'One jet or fifteen: the camera flies with them and keeps them big in the frame.',
  category: 'Camera & time',
  feature: NAME,
  controls: {
    pc: 'Tab → World → Camera → Frame the formation: Side / Behind / Below / Front / Above / Long lens · Orbit my plane · C = your camera back',
    pad: 'GOD → World → Camera → Frame the formation · CAM = your camera back',
    phone: '☰ GOD → World → Camera → Frame the formation · drag the screen = your camera back',
  },
  tryIt: 'director off; formation 5 jets v at me flyby in 25; wait 1; camera frame jets side; wait 8; camera frame below over 3',
  caption: { pc: 'Tab → World → Camera → Frame the formation', pad: 'GOD → World → Camera', phone: '☰ → World → Camera' },
  icon: '✈️',
});
