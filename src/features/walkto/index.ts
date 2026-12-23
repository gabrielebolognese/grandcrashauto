/**
 * FR-0003 · The character on foot walks (or runs) somewhere by himself and stops there: `walk to …`, God → World →
 * Walk by himself. Way finding and arrival: src/walk/AutoWalk.ts; the walker takes its heading in updateWorld.
 * `walk` alone stays the old built-in: leave the pilot seat and walk the cabin.
 */
import type { GameContext } from '../../game/contracts';
import { defineFeatureConfig, registerFeature, type FeatureSystem } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem } from '../../game/registry';
import type { AutoWalkEnd, AutoWalkGoal } from '../../walk/AutoWalk';

const NAME = 'walkto';
/** m/s: a stroll and a run (the keys go 7.2 / 10.8 outside, too fast for a story). max m from here. */
const CFG = defineFeatureConfig(NAME, { walk: 1.5, run: 5, max: 2000 });

declare module '../../core/events' {
  interface GameEvents {
    /** FR-0003: the scripted walk is over. */
    'walkto.end': { why: AutoWalkEnd; to: string };
  }
}

const USAGE = 'walk to <X Z | ahead N | back N | left N | right N | car | camera | place> [run | speed V] [enter] · walk stop';
const DIRS = ['ahead', 'back', 'left', 'right'];
const WHY: Record<AutoWalkEnd, string> = {
  arrived: 'he is there', stopped: 'he stopped', blocked: 'something is in the way', keys: 'you took over', knocked: 'he was knocked down', moved: 'he was moved',
};

class WalkToSystem implements FeatureSystem {
  readonly name = NAME;
  private to = '';
  private enter = false;
  private last: AutoWalkEnd | null = null;
  private serial = -1;

  constructor(private readonly ctx: GameContext) {}

  init(): void {}

  update(): void {
    const a = this.ctx.walker.auto;
    if (!a?.ended) return;
    if (a.serial !== this.serial) {
      // someone else sent him and reads how it ended (board parked …)
      this.enter = false;
      return;
    }
    const why = (this.last = a.ended);
    a.ended = null;
    this.ctx.events.emit('walkto.end', { why, to: this.to });
    if (this.enter && why === 'arrived' && this.ctx.game.mode === 'foot') this.ctx.control.active.interact?.();
    this.enter = false;
  }

  /** From the god menu: the answer is a toast. */
  byHand(args: string[]): void {
    const r = this.command(args);
    this.ctx.events.emit('toast', { text: `🚶 ${r.replace(/^error: /, '')}`, ms: 1800 });
  }

  /** The words after `walk`. */
  command(args: string[]): string {
    const { ctx } = this;
    const w = ctx.walker, a = w.auto;
    if (!a) return 'error: this walker cannot walk by himself';
    if (args[0] === 'stop' || args[0] === 'off') {
      if (!a.active) return 'he is not walking anywhere';
      a.stop('stopped');
      return 'walk stopped';
    }
    const q = args[0] === 'to' ? args.slice(1) : args.slice();
    let pace = CFG.walk, enter = false;
    // options from the end, so a place name can be several words
    for (let more = true; more && q.length; ) {
      more = false;
      const l = q[q.length - 1], v = parseFloat(l);
      if (l === 'run' || l === 'enter' || l === 'walk') {
        if (l === 'run') pace = CFG.run;
        else if (l === 'enter') enter = true;
        q.pop();
        more = true;
      } else if (q[q.length - 2] === 'speed') {
        if (!(v > 0)) return 'error: speed is in m/s: walk to ahead 20 speed 2.5';
        pace = Math.min(10.8, Math.max(0.4, v));
        q.length -= 2;
        more = true;
      }
    }
    if (!q.length) return `error: where to? ${USAGE}`;
    const no = w.walkBlock;
    const f = w.worldPosition;
    if (no || !f) return `error: ${no ?? 'only on foot (become foot first)'}`;
    const o = ctx.origin.offset;
    const x0 = f.x + o.x, z0 = f.z + o.z;
    const goal: AutoWalkGoal = { x: x0, z: z0 };
    let name = q.join(' ');
    if (DIRS.includes(q[0]) && (q.length < 2 || Number.isFinite(parseFloat(q[1])))) {
      // relative to where he looks (what `hold moveY 1` calls forward); pairs add up: ahead 10 left 4
      const yaw = w.worldYaw ?? 0, s = Math.sin(yaw), c = Math.cos(yaw);
      for (let i = 0; i < q.length; i += 2) {
        const n = parseFloat(q[i + 1]);
        if (!DIRS.includes(q[i]) || !Number.isFinite(n)) return `error: metres? walk to ahead 20 · walk to ahead 10 left 4`;
        const side = q[i] === 'left' || q[i] === 'right', k = q[i] === 'back' || q[i] === 'right' ? -n : n;
        goal.x += (side ? c : s) * k;
        goal.z += (side ? -s : c) * k;
      }
    } else if (name === 'car' || name === 'my car') {
      if (!ctx.vehicle.active) return 'error: your car is not here';
      // beside the door on his side of it, live (the car may still roll)
      const st = ctx.vehicle.state;
      const side = (f.x - st.position.x) * st.forward.z - (f.z - st.position.z) * st.forward.x >= 0 ? 1 : -1;
      goal.track = (out) => {
        const off = ctx.origin.offset, k = side * 1.7 * (ctx.vehicle.sizeScale ?? 1);
        out.x = st.position.x + st.forward.z * k + off.x;
        out.z = st.position.z - st.forward.x * k + off.z;
      };
      goal.track(goal);
      name = 'your car';
    } else if (name === 'camera' || name === 'cam' || name === 'me') {
      // up to the lens as it stands now, two metres short of it
      const p = ctx.engine.camera.position;
      const dx = p.x - f.x, dz = p.z - f.z, d = Math.sqrt(dx * dx + dz * dz);
      if (d < 2.5) return 'error: the camera is already right in front of him';
      goal.x += dx * (1 - 2 / d);
      goal.z += dz * (1 - 2 / d);
      goal.turn = false;
      name = 'the camera';
    } else {
      const t = ctx.commands.findTarget(q);
      if (!t) return `error: no place "${name}". ${USAGE}`;
      goal.x = t.x;
      goal.z = t.z;
      name = t.name;
    }
    if (enter && !goal.track) return 'error: enter needs the car: walk to car enter';
    const dx = goal.x - x0, dz = goal.z - z0, d = Math.sqrt(dx * dx + dz * dz);
    if (d > CFG.max) return `error: ${name} is ${Math.round(d)} m away (${CFG.max} m at most): teleport nearer first`;
    this.to = name;
    this.enter = enter;
    this.last = null;
    const v = pace * Math.pow(w.sizeScale ?? 1, 0.75);
    a.start(goal, pace, d > 0.05 ? Math.atan2(dx, dz) : (w.worldYaw ?? 0));
    this.serial = a.serial;
    return `${pace > 2.4 ? 'run' : 'walk'} to ${name}: ${d.toFixed(1)} m, about ${(d / v + v / 4.5).toFixed(1)} s (X ${goal.x.toFixed(1)} Z ${goal.z.toFixed(1)})`;
  }

  state(): Record<string, unknown> {
    const a = this.ctx.walker.auto;
    const on = !!a?.active;
    return {
      walking: on, to: this.to || null, left: on && Number.isFinite(a.left) ? Math.round(a.left * 10) / 10 : null,
      goal: on ? [Math.round(a.goal.x * 10) / 10, Math.round(a.goal.z * 10) / 10] : null, ended: on ? null : this.last,
      why: !on && this.last ? WHY[this.last] : null,
    };
  }
}

let sys: WalkToSystem | null = null;
registerFeature({ name: NAME, ids: ['FR-0003'], slot: 'postCamera', create: (ctx) => (sys = new WalkToSystem(ctx)) });

const ITEMS: [string, string, string, string][] = [
  ['ahead', '🚶', 'Walk 20 m ahead', 'to ahead 20'],
  ['run', '🏃', 'Run 40 m ahead', 'to ahead 40 run'],
  ['car', '🚗', 'Walk to my car and get in', 'to car enter'],
  ['stop', '✋', 'Stop walking', 'stop'],
];
for (const [id, icon, label, words] of ITEMS) {
  registerGodItem({
    id: `${NAME}.${id}`, tab: 'world', section: 'Walk by himself', label, icon, feature: NAME, kind: 'button',
    command: `walk ${words}`, onPress: () => sys?.byHand(words.split(' ')),
  });
}

registerCodex({
  id: 'FR-0003', title: 'Walk to', category: 'People', feature: NAME,
  pitch: 'Your character walks or runs to a spot by himself, goes round what is in the way and stops there. Hands free for the camera.',
  controls: {
    pc: 'On foot: Tab → World → Walk by himself (20 m ahead · run 40 m · to my car and in) · W A S D = you take over',
    pad: 'On foot: GOD → World → Walk by himself · left stick = you take over',
    phone: 'On foot: ☰ GOD → World → Walk by himself · move stick = you take over',
  },
  tryIt: 'become foot; wait 1.5; walk to ahead 14; wait 11; gesture wave at camera; wait 2; walk to car run enter',
  icon: '🚶',
});

registerAgentCommand(
  'walk',
  (args, _raw, ctx) => {
    if (args[0] === 'to' || args[0] === 'stop' || args[0] === 'off' || DIRS.includes(args[0])) return sys ? sys.command(args) : 'error: the walkto feature is off';
    // the built-in this replaces: out of the pilot seat, into the cabin
    return ctx.walker.start() ? 'walking in the cabin' : `error: cannot walk the cabin here (big planes only, in flight or wreck). On foot: ${USAGE}`;
  },
  `${USAGE} · on foot he goes there by himself and stops (1.5 m/s, run 5; round obstacles; enter = into the car) · walk = leave the pilot seat and walk the cabin`,
  { feature: NAME, override: true },
);

registerAgentState(NAME, () => sys?.state() ?? null);
