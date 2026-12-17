/**
 * T8-N09 · THOUSAND-WAY: six jump ships drop 400 skydivers in coloured smoke; they build a giant formation (snowflake,
 * mandala, heart, star, ring, a word) over the city, rotate, take a second point, then break off and 400 canopies bloom.
 * Fly a jet through it. Join it and DOCK into the glowing slot (F). The sky photograph freezes the moment it completes.
 * Spawn ▸ Wild ▸ Sky record · Chaos ▸ Sky record · `skyrecord …` · Codex T8-N09.
 */
import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerAimProvider, registerCodex, registerGodItem, registerSpawnable, registerTargetProvider, type SpawnAt, type SpawnHandle } from '../../game/registry';
import { SHAPES, type ShapeId } from './shapes';
import { SkyRecord, type RecordOptions, type RecordPhase } from './SkyRecord';
import './config';

const NAME = 'skyrecord';

declare module '../../core/events' {
  interface GameEvents {
    /** T8-N09: a record started (LOCAL ground point under the formation). */
    'skyrecord.start': { position: THREE.Vector3; n: number; shape: string };
    /** T8-N09: phase change (inbound / exit / build / complete / second / breakoff / canopy / done). */
    'skyrecord.phase': { phase: RecordPhase; docked: number; n: number };
    /** T8-N09: the formation completed (LOCAL centre). */
    'skyrecord.complete': { position: THREE.Vector3; docked: number; n: number };
    'skyrecord.end': Record<string, never>;
  }
}

/** Public API: ctx.features.skyrecord. */
export interface SkyRecordApi {
  start(o?: RecordOptions): string;
  join(): string;
  dock(): boolean;
  breakoff(): string;
  photo(): string;
  end(): string;
  stats(): Record<string, unknown>;
  readonly live: boolean;
}

declare module '../../game/features' {
  interface FeatureMap {
    skyrecord: SkyRecordApi;
  }
}

let sys: SkyRecord | null = null;
let gctx: GameContext | null = null;
const _v = new THREE.Vector3();

registerFeature({
  name: NAME,
  ids: ['T8-N09'],
  slot: 'postVehicle',
  create(ctx) {
    gctx = ctx;
    // Game sets ctx.features.skyrecord = this system (it implements SkyRecordApi)
    const s = (sys = new SkyRecord(ctx));
    // phone / everyone: the chip (tap = director on the formation), the DOCK context button near your slot
    s.chip = ctx.ui.addButton({
      id: 'skyrecord.chip', slot: 'chip', label: '', icon: '🪂', modes: 'all', priority: 5,
      visible: () => s.live,
      onPress: () => {
        const c = s.centreOf(_v);
        if (!c) return;
        const d = ctx.features.director;
        const r = d?.cut?.(c, { radius: 160, seconds: 8 });
        if (!r && !d?.request({ position: c.clone(), kind: 'skyrecord', radius: 160, duration: 6, score: 6 })) ctx.events.emit('toast', { text: '🎬 the director is off (O)', ms: 1400 });
      },
    });
    ctx.ui.addButton({
      id: 'skyrecord.dock', slot: 'context', label: 'DOCK', icon: '🤝', modes: ['foot'], priority: 7,
      visible: () => s.canDock(),
      onPress: () => void s.tryDock(),
    });
    return s;
  },
});

function toast(text: string | undefined): void {
  if (text && gctx) gctx.events.emit('toast', { text, ms: 2800 });
}

const handle = (): SpawnHandle => ({
  get alive() {
    return !!sys?.live;
  },
  get position() {
    return sys?.centreOf(new THREE.Vector3()) ?? null;
  },
  despawn: () => void sys?.end(),
});

const spawnAt = (at: SpawnAt, o: RecordOptions): SpawnHandle | null => {
  if (!sys) return null;
  const p = at.position.clone();
  if (at.how === 'front' || at.how === 'sky') {
    p.x += Math.sin(at.yaw) * 300;
    p.z += Math.cos(at.yaw) * 300;
  }
  toast(sys.start({ ...o, at: p }));
  return sys.live ? handle() : null;
};

const SPAWNS: { id: string; name: string; icon: string; o: RecordOptions }[] = [
  { id: 'skyrecord.400', name: 'Sky record: 400-way snowflake', icon: '🪂', o: { shape: 'snowflake' } },
  { id: 'skyrecord.heart', name: 'Sky record: heart', icon: '💗', o: { shape: 'heart' } },
  { id: 'skyrecord.mandala', name: 'Sky record: spinning mandala', icon: '🌀', o: { shape: 'mandala' } },
  { id: 'skyrecord.star', name: 'Sky record: star', icon: '⭐', o: { shape: 'star' } },
  { id: 'skyrecord.word', name: 'Sky record: your name in the sky', icon: '🔤', o: { shape: 'word' } },
  { id: 'skyrecord.night', name: 'Sky record at night (LED suits + flares)', icon: '🌌', o: { shape: 'snowflake', night: true } },
  { id: 'skyrecord.200', name: 'Sky record: 200-way ring', icon: '⭕', o: { shape: 'ring', n: 200 } },
  { id: 'skyrecord.100', name: 'Sky record: 100-way star', icon: '✳', o: { shape: 'star', n: 100 } },
];
for (const d of SPAWNS) {
  registerSpawnable({
    id: d.id, name: d.name, icon: d.icon, group: 'Wild', feature: NAME, footprint: 160, cost: { draws: 14, bodies: 0 },
    spawn: (at) => spawnAt(at, d.o),
  });
}
registerSpawnable({
  id: 'skyrecord.join', name: 'Join the record (you jump from the last ship)', icon: '🤝', group: 'Wild', feature: NAME, footprint: 1,
  spawn: () => {
    toast(sys?.joinRecord());
    return sys?.live ? handle() : null;
  },
});

// ── God → Chaos → Sky record ──
const god = (id: string, label: string, icon: string, command: string) =>
  registerGodItem({ id: `skyrecord.${id}`, tab: 'chaos', section: 'Sky record', label, icon, feature: NAME, kind: 'button', command, onPress: () => toast(gctx?.commands.exec?.(command) as string | undefined) });
god('start', '400-way snowflake', '🪂', 'skyrecord 400 snowflake');
god('heart', 'Heart in the sky', '💗', 'skyrecord heart');
god('night', 'Night record (LED + flares)', '🌌', 'skyrecord night');
god('join', 'Join the record', '🤝', 'skyrecord join');
god('breakoff', 'Breakoff now (the bloom)', '💫', 'skyrecord breakoff');
god('end', 'End the record', '🧹', 'skyrecord end');

// ── fly to / target / director ──
registerTargetProvider((words, ctx) => {
  if (!sys?.live) return null;
  const w = words.join(' ');
  if (!/\b(skyrecord|sky record|record|formation|skydivers|thousand-way)\b/.test(w)) return null;
  const c = sys.centreOf(_v);
  if (!c) return null;
  const o = ctx.origin.offset;
  const s = sys;
  return {
    x: c.x + o.x, z: c.z + o.z, name: `the ${s.n}-way formation`,
    track: () => {
      const p = s.centreOf(_v);
      if (!p) return null;
      const off = ctx.origin.offset;
      return { x: p.x + off.x, y: p.y, z: p.z + off.z };
    },
  };
}, NAME);

registerAimProvider((ax, az, ctx) => {
  if (!sys?.live) return null;
  const c = sys.centreOf(_v);
  if (!c) return null;
  const o = ctx.origin.offset;
  const dx = c.x + o.x - ax, dz = c.z + o.z - az;
  return dx * dx + dz * dz < 160000 ? c.y : null;
}, NAME);

// ── commands ──
const DOC =
  'skyrecord [n 100..400] [snowflake|mandala|heart|star|ring|word <TEXT>] [over <place>] [night] — six jump ships drop n skydivers in coloured smoke over the spot ahead (or the place); ' +
  'they build the shape at ~4.5 km, rotate, take a second point, break off at 1.5 km and the canopies bloom · ' +
  'skyrecord join — you ride the last ship\'s ramp and exit with its stream (fly to the glowing slot, F = dock) · skyrecord dock · ' +
  'skyrecord breakoff — the starburst + bloom now · skyrecord photo — the freeze-frame sky photograph now · skyrecord end · skyrecord stats';

registerAgentCommand(
  NAME,
  (args, raw, ctx) => {
    gctx = ctx;
    if (!sys) return 'error: skyrecord feature not loaded';
    const sub = args[0] ?? '';
    if (sub === 'stats' || sub === 'status' || sub === 'state') return JSON.stringify(sys.stats());
    if (sub === 'end' || sub === 'stop' || sub === 'clear' || sub === 'off') return sys.end();
    if (sub === 'join') return sys.joinRecord();
    if (sub === 'dock') return sys.tryDock() ? '🤝 docked' : 'error: not within 6 m of your free slot (skyrecord join first, then fly to the glow)';
    if (sub === 'breakoff' || sub === 'bloom') return sys.breakoff();
    if (sub === 'photo') return sys.takePhoto();
    const o: RecordOptions = {};
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      const n = Number(a);
      if (Number.isFinite(n) && n > 0) o.n = n;
      else if (a === 'night') o.night = true;
      else if (a === 'day') o.night = false;
      else if ((SHAPES as readonly string[]).includes(a)) {
        o.shape = a as ShapeId;
        if (a === 'word' && args[i + 1] && args[i + 1] !== 'over' && args[i + 1] !== 'night') {
          // keep the original case from the raw text
          const m = /\bword\s+(\S+)/i.exec(raw);
          o.word = (m?.[1] ?? args[i + 1]).toUpperCase();
          i++;
        }
      } else if (a === 'over' || a === 'at') {
        const words = args.slice(i + 1).filter((x) => x !== 'night' && x !== 'day');
        const t = ctx.commands.findTarget(words);
        if (!t) return `error: unknown place "${words.join(' ')}"`;
        const off = ctx.origin.offset;
        o.at = new THREE.Vector3(t.x - off.x, 0, t.z - off.z);
        break;
      }
    }
    return sys.start(o);
  },
  DOC,
  { feature: NAME, aliases: ['thousandway', 'bigway'] },
);

registerAgentState(NAME, () => (sys?.live ? sys.stats() : null));

registerCodex({
  id: 'T8-N09',
  title: 'Thousand-Way',
  pitch: 'Four hundred skydivers build a picture in the sky. Fly a jet through it.',
  category: 'Spectacle',
  feature: NAME,
  controls: {
    pc: 'Tab ▸ Spawn ▸ Wild ▸ Sky record (shapes, 100/200/400, night) / Join the record · in freefall fly with WASD (Shift dives), near the glowing slot F = DOCK · G pulls the chute after the breakoff.',
    pad: 'GOD ▸ Spawn ▸ Wild ▸ Sky record / Join · INTERACT = dock near the glowing slot.',
    phone: '☰ GOD ▸ Spawn ▸ Wild, same entries · the 🪂 400-WAY chip (tap = director on the formation) · DOCK near the glowing slot.',
  },
  tryIt: 'skyrecord 400 snowflake; wait 2; become plane.wraith',
});
