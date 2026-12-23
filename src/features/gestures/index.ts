/**
 * FR-0002 · Gestures for the character on foot: look up, wave, shrug, flinch, point, facepalm. Each plays once and he
 * goes back to standing or walking; walking, only his arm, head and torso act. People nearby look where he looks.
 * T / L3 / the phone's REACT chip play the next one · God → World → Gestures · `gesture …` (alias `emote`) · Codex.
 * The clips: src/npc/clips.ts; the layer: src/npc/gestures.ts; turning and aiming: src/walk/Walker.ts.
 */
import type * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registerFeature, type FeatureSystem } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem } from '../../game/registry';
import { GESTURE_NAMES, type GestureName } from '../../npc/gestures';
import type { GestureAim } from '../../walk/Walker';

const NAME = 'gestures';
const NEXT = `${NAME}.next`;

declare module '../../game/contracts' {
  interface INpcSystem {
    /** FR-0002: people within radius of (x, z) look at a LOCAL point for `seconds`; how many. */
    stare?(x: number, z: number, radius: number, at: { x: number; y: number; z: number }, seconds: number): number;
  }
}

const INFO: Record<GestureName, { icon: string; label: string }> = {
  wave: { icon: '👋', label: 'Wave' },
  point: { icon: '👉', label: 'Point' },
  shrug: { icon: '🤷', label: 'Shrug' },
  lookup: { icon: '👀', label: 'Look up' },
  facepalm: { icon: '🤦', label: 'Facepalm' },
  flinch: { icon: '🙈', label: 'Flinch' },
};
/** The order T walks through. */
const ORDER = Object.keys(INFO) as GestureName[];
const ALIASES: Record<string, GestureName> = { look: 'lookup', 'look-up': 'lookup', sky: 'lookup', hello: 'wave', duck: 'flinch', cover: 'flinch' };
const nameOf = (w: string | undefined): GestureName | null =>
  !w ? null : (GESTURE_NAMES as string[]).includes(w) ? (w as GestureName) : Object.prototype.hasOwnProperty.call(ALIASES, w) ? ALIASES[w] : null;

const USAGE = `gesture ${GESTURE_NAMES.join('|')} [at camera | car | blast | <X Z> | <place>] [up H] [for S] [alone]`;
/** People this near follow his eyes / his arm / his wave (m). */
const STARE_R = 22;

class GestureSystem implements FeatureSystem {
  readonly name = NAME;
  private next = 0;
  private count = 0;
  private last = '';
  /** The last explosion, ABSOLUTE. */
  private readonly blast = { has: false, x: 0, y: 0, z: 0 };
  private off: (() => void) | null = null;
  private readonly at = { x: 0, y: 0, z: 0 };

  constructor(private readonly ctx: GameContext) {
    ctx.input.registerAction(NEXT, {
      label: 'On foot: gesture (wave, point, shrug, look up, facepalm, flinch: each press the next)',
      keys: ['KeyT'], pad: ['HORN'], touch: 'chip', modes: ['foot'],
      when: () => ctx.game.mode === 'foot' && ctx.walker.mode === 'ground',
    });
    ctx.ui.addButton({
      id: NEXT, slot: 'chip', label: 'REACT', icon: '👋', modes: ['foot'], touchOnly: true, priority: 1, action: NEXT,
      visible: () => ctx.walker.mode === 'ground',
    });
  }

  init(): void {
    this.off = this.ctx.events.on('explosion', (e) => {
      const o = this.ctx.origin.offset, p: THREE.Vector3 = e.position;
      this.blast.has = true;
      this.blast.x = p.x + o.x;
      this.blast.y = p.y;
      this.blast.z = p.z + o.z;
    });
  }

  update(): void {
    if (!this.ctx.input.pressed(NEXT)) return;
    const g = ORDER[this.next];
    this.next = (this.next + 1) % ORDER.length;
    if (this.byHand(g)) this.ctx.events.emit('toast', { text: `${INFO[g].icon} ${INFO[g].label}`, ms: 900 });
  }

  /** From a key or the god menu: point / look go where you look, the others are played to the camera. */
  byHand(g: GestureName): boolean {
    const r = this.play(g, 0, { kind: g === 'point' || g === 'lookup' ? 'look' : 'camera' }, true);
    if (typeof r === 'string') this.ctx.events.emit('toast', { text: `${INFO[g].icon} ${r[0].toUpperCase()}${r.slice(1)}`, ms: 1600 });
    return typeof r === 'number';
  }

  /** Seconds it lasts, or why not. */
  play(g: GestureName, seconds: number, aim: GestureAim | null, crowd: boolean): number | string {
    const w = this.ctx.walker;
    const no = w.gesture ? w.gestureBlock : 'the walker has no gestures';
    if (no) return no;
    const s = w.gesture!(g, seconds, aim);
    if (!(s > 0)) return 'he cannot do that now';
    this.count++;
    this.last = g;
    if (crowd) this.crowd(g, s, aim);
    return s;
  }

  /** Look up or point in a street and everyone near looks there too; wave and they look at you. */
  private crowd(g: GestureName, s: number, aim: GestureAim | null): void {
    const { ctx, at } = this;
    const f = ctx.walker.focus;
    if (!f || ctx.walker.mode !== 'ground' || (g !== 'lookup' && g !== 'point' && g !== 'wave')) return;
    if (g === 'wave') {
      at.x = f.x;
      at.y = f.y + 1.6;
      at.z = f.z;
    } else if (aim?.kind === 'point') {
      const o = ctx.origin.offset;
      at.x = aim.x - o.x;
      at.z = aim.z - o.z;
      at.y = Number.isNaN(aim.y) ? f.y + 60 : aim.y;
    } else if (aim?.kind === 'car') {
      const p = ctx.vehicle.state.position;
      at.x = p.x;
      at.y = p.y + 0.8;
      at.z = p.z;
    } else {
      const yaw = ctx.walker.worldYaw ?? 0;
      at.x = f.x + Math.sin(yaw) * 70;
      at.z = f.z + Math.cos(yaw) * 70;
      at.y = f.y + (g === 'lookup' ? 60 : 2);
    }
    ctx.npcs.stare?.(f.x, f.z, STARE_R, at, s + 0.8);
  }

  command(args: string[]): string {
    const { ctx } = this;
    const a0 = args[0];
    if (!a0 || a0 === 'list') return `${USAGE} · gesture stop`;
    if (a0 === 'stop' || a0 === 'off') {
      ctx.walker.stopGesture?.();
      return 'gesture stopped';
    }
    const g = nameOf(a0);
    if (!g) return `error: no gesture "${a0}". ${USAGE}`;
    const rest = args.slice(1);
    let seconds = 0, up = NaN, crowd = true;
    // options from the end, so a place name can be several words
    for (let more = true; more && rest.length; ) {
      more = false;
      const k = rest[rest.length - 2], v = parseFloat(rest[rest.length - 1]);
      if (rest[rest.length - 1] === 'alone') {
        crowd = false;
        rest.pop();
        more = true;
      } else if ((k === 'for' || k === 'up') && Number.isFinite(v)) {
        if (k === 'for') seconds = v;
        else up = v;
        rest.length -= 2;
        more = true;
      }
    }
    let aim: GestureAim | null = null, where = '';
    if (rest.length) {
      const words = rest[0] === 'at' ? rest.slice(1) : rest;
      const q = words.join(' ');
      if (q === 'camera' || q === 'cam' || q === 'me') aim = { kind: 'camera' };
      else if (q === 'car' || q === 'my car') aim = { kind: 'car' };
      else if (q === 'blast' || q === 'explosion') {
        if (!this.blast.has) return 'error: nothing has exploded yet (gesture … at blast looks at the last explosion)';
        aim = { kind: 'point', x: this.blast.x, y: this.blast.y + (Number.isNaN(up) ? 1 : up), z: this.blast.z };
      } else {
        const t = ctx.commands.findTarget(words);
        if (!t) return `error: no target "${q}". ${USAGE}`;
        const o = ctx.origin.offset;
        const ground = ctx.world.groundHeightAt(t.x - o.x, t.z - o.z);
        const y = !Number.isNaN(up) ? ground + up : g === 'lookup' ? NaN : (ctx.commands.aimAt(t.x, t.z) ?? ground + 1.5);
        aim = { kind: 'point', x: t.x, y, z: t.z };
        where = t.name;
      }
      where ||= q;
    } else if (!Number.isNaN(up)) return 'error: `up H` needs a target: gesture lookup at <X Z> up 200';
    const r = this.play(g, seconds, aim, crowd);
    return typeof r === 'string' ? `error: ${r}` : `gesture ${g}${where ? ` at ${where}` : ''}: ${r.toFixed(1)} s`;
  }

  state(): Record<string, unknown> {
    return { playing: this.ctx.walker.gesturing ?? null, last: this.last || null, played: this.count };
  }

  dispose(): void {
    this.off?.();
    this.off = null;
  }
}

let sys: GestureSystem | null = null;
registerFeature({ name: NAME, ids: ['FR-0002'], slot: 'postCamera', create: (ctx) => (sys = new GestureSystem(ctx)) });

for (const g of ORDER) {
  registerGodItem({
    id: `${NAME}.${g}`, tab: 'world', section: 'Gestures', label: `${INFO[g].label} (on foot)`, icon: INFO[g].icon, feature: NAME, kind: 'button',
    command: `gesture ${g}`, onPress: () => void sys?.byHand(g),
  });
}

registerCodex({
  id: 'FR-0002', title: 'Gestures', category: 'People', feature: NAME,
  pitch: 'Look up at the meteor, wave at the camera, shrug at the burning car. People near you look where you look.',
  controls: {
    pc: 'On foot: T = wave, then point, shrug, look up, facepalm, flinch (each press the next; works while you walk) · Tab → World → Gestures picks one',
    pad: 'On foot: L3 = the next gesture · GOD → World → Gestures picks one',
    phone: 'On foot: 👋 REACT chip = the next gesture · ☰ GOD → World → Gestures picks one',
  },
  actions: [NEXT],
  tryIt: 'become foot; wait 1.5; gesture wave at camera; wait 2.4; gesture lookup; wait 2.6; gesture facepalm at camera',
  icon: '🤷',
});

registerAgentCommand(
  'gesture',
  (args) => (sys ? sys.command(args) : 'error: the gestures feature is off'),
  `${USAGE} · one gesture of the character on foot, then he goes back to standing or walking (1.4–2 s; for S holds it up to 20 s; at … turns him to it, walking only his arm and head; alone = nobody near follows his eyes) · gesture stop`,
  { feature: NAME, aliases: ['emote'] },
);

registerAgentState(NAME, () => sys?.state() ?? null);
