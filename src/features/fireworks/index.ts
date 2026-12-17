/**
 * Y10 · Fireworks show. A barge anchored off the nearest shore (Lake City: in front of the beach concert) fires a
 * seeded 90 s program: opening → body → build → finale (salutes), then writes "GCA" in gold. Fly through it, or blow
 * up the barge (D01, 1200 HP): everything left fires sideways for 6 s, the barge goes up and sinks.
 * Spawn → Wild → Fireworks (show / finale / barge here) · God → Chaos → Fireworks · `fireworks …` · Codex Y10.
 */
import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerSpawnable, registerTargetProvider, type SpawnHandle } from '../../game/registry';
import { FW } from './config';
import { FireworksSystem } from './FireworksSystem';

const NAME = 'fireworks';

declare module '../../game/features' {
  interface FeatureMap {
    fireworks: FireworksApi;
  }
}

/** Public API: ctx.features.fireworks. */
export interface FireworksApi {
  readonly state: string;
  readonly shellsLive: number;
  /** at: LOCAL point (null = nearest lake / the concert). */
  start(kind: 'show' | 'finale', at: THREE.Vector3 | null, keepTime: boolean): string;
  stop(): string;
  blowBarge(): string;
  /** T8-N11-b · one shell from a LOCAL point, bursting exactly tb s later (h above it, dx / dz aside). PAT ids from Patterns. */
  shell(from: THREE.Vector3, tb: number, o?: { dx?: number; dz?: number; h?: number; pat?: number; c1?: number; c2?: number; big?: number; whistle?: boolean }): boolean;
  bargeAbs(): { x: number; z: number } | null;
  info(): Record<string, unknown>;
}

let sys: FireworksSystem | null = null;
let gctx: GameContext | null = null;

registerFeature({
  name: NAME,
  ids: ['Y10'],
  slot: 'fx',
  create(ctx) {
    sys = new FireworksSystem(ctx);
    gctx = ctx;
    ctx.features.fireworks = sys;
    return sys;
  },
});

// ── spawn handles: alive while the show runs, at the barge ──
const _hp = new THREE.Vector3();
function handle(): SpawnHandle {
  return {
    get alive() {
      return !!sys && sys.state !== 'idle';
    },
    get position() {
      const b = sys?.barge;
      return b?.placed ? _hp.copy(b.pos) : null;
    },
    despawn: () => void sys?.stop(),
  };
}

registerSpawnable({
  id: 'fireworks.show', name: 'Fireworks: show (90 s) over the nearest lake', icon: '🎆', group: 'Wild', feature: NAME, footprint: 40,
  cost: { draws: 2 },
  spawn: () => (sys && !sys.start('show', null, false).startsWith('error') ? handle() : null),
});
registerSpawnable({
  id: 'fireworks.finale', name: 'Fireworks: finale only (20 s)', icon: '🎇', group: 'Wild', feature: NAME, footprint: 40,
  cost: { draws: 2 },
  spawn: () => (sys && !sys.start('finale', null, false).startsWith('error') ? handle() : null),
});
registerSpawnable({
  id: 'fireworks.barge', name: 'Fireworks: barge here (show from this spot)', icon: '⛴️', group: 'Wild', feature: NAME, footprint: 40,
  cost: { draws: 2 },
  spawn: (at) => (sys && !sys.start('show', at.position, false).startsWith('error') ? handle() : null),
});

// ── God → Chaos → Fireworks ──
const SECTION = 'Fireworks';
registerGodItem({
  id: 'fireworks.show', tab: 'chaos', section: SECTION, label: 'Fireworks show (90 s)', icon: '🎆', feature: NAME, kind: 'button',
  onPress: () => toast(sys?.start('show', null, false)), command: 'fireworks show',
});
registerGodItem({
  id: 'fireworks.finale', tab: 'chaos', section: SECTION, label: 'Fireworks finale (20 s)', icon: '🎇', feature: NAME, kind: 'button',
  onPress: () => toast(sys?.start('finale', null, false)), command: 'fireworks finale',
});
registerGodItem({
  id: 'fireworks.barge', tab: 'chaos', section: SECTION, label: 'Blow up the fireworks barge', icon: '💥', feature: NAME, kind: 'button',
  onPress: () => toast(sys?.blowBarge()), command: 'fireworks barge',
});
registerGodItem({
  id: 'fireworks.stop', tab: 'chaos', section: SECTION, label: 'Stop the fireworks', icon: '⏹️', feature: NAME, kind: 'button',
  onPress: () => toast(sys?.stop()), command: 'fireworks stop',
});
registerGodItem({
  id: 'fireworks.keeptime', tab: 'chaos', section: SECTION, label: 'Fireworks keep the time of day', icon: '🕰️', feature: NAME, kind: 'toggle',
  get: () => FW.keepTime, set: (v) => void (FW.keepTime = !!v),
});

function toast(text: string | undefined): void {
  if (text && gctx) gctx.events.emit('toast', { text, ms: 2600 });
}

// ── commands ──
registerAgentCommand(
  NAME,
  (args, _raw, ctx) => {
    gctx = ctx;
    if (!sys) return 'error: fireworks feature not loaded';
    const sub = args[0] ?? 'status';
    if (sub === 'stop' || sub === 'off' || sub === 'end') return sys.stop();
    if (sub === 'barge' || sub === 'boom' || sub === 'blow') return sys.blowBarge();
    if (sub === 'status' || sub === 'state') return JSON.stringify(sys.info());
    if (sub === 'show' || sub === 'finale' || sub === 'start') {
      const kind = sub === 'finale' ? 'finale' : 'show';
      const keep = args.includes('keep') || args.includes('keeptime');
      const ai = args.indexOf('at');
      let at: THREE.Vector3 | null = null;
      if (args.includes('here')) {
        const p = ctx.control.handoff().position;
        at = new THREE.Vector3(p.x, 0, p.z);
      } else if (ai >= 0) {
        const words = args.slice(ai + 1).filter((w) => w !== 'keep' && w !== 'time' && w !== 'keeptime');
        if (words.length && !(words.length === 1 && words[0] === 'lake')) {
          const t = ctx.commands.findTarget(words);
          if (!t) return `error: no place called "${words.join(' ')}" (try: fireworks show at concert / at beach / at <x> <z>)`;
          const o = ctx.origin.offset;
          at = new THREE.Vector3(t.x - o.x, 0, t.z - o.z);
        }
      }
      return sys.start(kind, at, keep);
    }
    return 'error: fireworks show|finale [at lake|at <where>|here] [keep time] · fireworks barge · fireworks stop · fireworks status';
  },
  'fireworks show|finale [at lake|at <where>|here] [keep time] — a night show from a barge off the nearest shore (clock → 22:30 unless keep time) · fireworks barge — blow the barge up (everything left fires sideways, then it sinks) · fireworks stop · fireworks status',
  { feature: NAME, aliases: ['firework'] },
);

registerAgentState(NAME, () => (sys ? sys.info() : null));

// `fly jumbo … target barge`, the director's `at fireworks`
registerTargetProvider((words) => {
  if (!sys) return null;
  const w = words.join(' ');
  if (!/\b(barge|fireworks?( barge| show)?)\b/.test(w)) return null;
  const at = sys.bargeAbs();
  return at ? { x: at.x, z: at.z, name: 'the fireworks barge' } : null;
}, NAME);

registerCodex({
  id: 'Y10',
  title: 'Fireworks show',
  pitch: 'A night show over the lake: fly through it, or blow up the barge.',
  category: 'Spectacle',
  feature: NAME,
  controls: {
    pc: 'Tab → Spawn → Wild → Fireworks (show 90 s / finale 20 s / barge here), or Tab → Chaos → Fireworks. The clock jumps to 22:30 unless "keep the time of day" is on. Shoot / ram / punch the barge (1200 HP) for the finale gone wrong.',
    pad: 'GOD → Spawn → Wild → Fireworks, or GOD → Chaos → Fireworks.',
    phone: '☰ GOD → Spawn → Wild → Fireworks → Show / Finale (no HUD button).',
  },
  tryIt: 'fireworks finale; wait 1; fly viper agl 220 speed 160 target barge',
});
