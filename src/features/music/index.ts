/**
 * F14 · Dynamic music: the feature side of the soundtrack (src/audio/music: MusicEngine, owned by Audio). This folder
 * keeps the on/off + mood lock (ctx.save), exposes `ctx.features.music` (stinger / beatPhase / state for F11, F06, Y13,
 * B23), the `music` command, the agent state, the Codex entry and the god-menu items (World → Music). Volume is core
 * Settings → Audio → Music (`musicVolume`).
 */
import type { GameContext } from '../../game/contracts';
import { registerFeature, type FeatureSystem } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem } from '../../game/registry';
import { MUSIC } from '../../audio/music/config';
import { MOOD_IDS } from '../../audio/music/Moods';
import { STINGER_KINDS, type StingerKind } from '../../audio/music/Stingers';
import type { MusicStateJson } from '../../audio/music/MusicEngine';

const NAME = 'music';

/** Public API: ctx.features.music. */
export interface MusicApi {
  readonly on: boolean;
  setOn(on: boolean): void;
  /** 'auto' | calm | explore | tension | action | epic | a mood id. Returns the applied word ('' = unknown). */
  setLock(word: string): string;
  readonly lock: string;
  /** A stinger now ('auto' = a big moment: hit / swallowed by the drop; 'milestone' = fanfare; 'apocalypse' = choir).
   *  False when the music isn't playing (callers play their own sound). */
  stinger(kind: string, score?: number): boolean;
  /** Beats elapsed (fraction = phase) while the music plays, else undefined (B23's realm beat follows it). */
  beatPhase(): number | undefined;
  state(): MusicStateJson | { on: boolean; started: false; volume: number; lock: string };
}

declare module '../../game/features' {
  interface FeatureMap {
    music: MusicApi;
  }
}

interface MusicSave {
  on: boolean;
  lock: string;
}

const LOCKS = ['auto', 'calm', 'explore', 'tension', 'action', 'epic', ...MOOD_IDS.filter((m) => m !== 'epic')];

class MusicFeature implements FeatureSystem, MusicApi {
  readonly name = NAME;
  private readonly save;
  private applied: unknown = null;

  constructor(private readonly ctx: GameContext) {
    this.save = ctx.save.feature<MusicSave>(NAME, { on: true, lock: 'auto' });
  }

  private get engine() {
    return this.ctx.audio.music ?? null;
  }

  get on(): boolean {
    return this.save.data.on !== false;
  }

  setOn(on: boolean): void {
    this.save.update((d) => (d.on = on));
    this.engine?.setOn(on);
  }

  get lock(): string {
    return this.engine?.lockName ?? this.save.data.lock ?? 'auto';
  }

  setLock(word: string): string {
    const w = String(word || '').toLowerCase();
    if (!LOCKS.includes(w)) return '';
    this.save.update((d) => (d.lock = w));
    return this.engine?.setLock(w) ?? w;
  }

  stinger(kind: string, score = 2): boolean {
    const e = this.engine;
    if (!e) return false;
    const k = String(kind);
    if (k === 'auto' || k === 'milestone' || k === 'apocalypse' || (STINGER_KINDS as readonly string[]).includes(k)) return e.stinger(k as StingerKind, score);
    return e.stinger('auto', score);
  }

  beatPhase(): number | undefined {
    return this.engine?.beatPhase();
  }

  state(): MusicStateJson | { on: boolean; started: false; volume: number; lock: string } {
    return this.engine?.state() ?? { on: this.on && MUSIC.enabled, started: false, volume: this.ctx.settings.values.musicVolume ?? 0.5, lock: this.save.data.lock ?? 'auto' };
  }

  init(): void {}

  /** Every frame, every state: hand the saved on/off + lock to the engine once it exists (after the first gesture). */
  uiUpdate(): void {
    const e = this.engine;
    if (!e || e === this.applied) return;
    this.applied = e;
    e.setOn(this.on);
    e.setLock(this.save.data.lock ?? 'auto');
  }
}

let sys: MusicFeature | null = null;
registerFeature({ name: NAME, ids: ['F14'], slot: 'fx', create: (ctx) => (sys = new MusicFeature(ctx)) });

const DOC =
  'music [status] · music on|off · music volume 0..1 · music mood auto|calm|explore|tension|action|epic|coastal|wild|eerie|mythic|absurd|neon|war|festival · music stinger [drop|hit|swell|fanfare|choir] · music hold on|off (one sustained string note: the last stand) · music victory — the dynamic soundtrack (F14)';

registerAgentCommand(
  NAME,
  (args, _raw, ctx) => {
    const s = sys;
    if (!s) return 'error: music feature not created';
    const a0 = (args[0] ?? 'status').toLowerCase();
    if (a0 === 'status' || a0 === 'state') return JSON.stringify(s.state());
    if (a0 === 'on' || a0 === 'off') {
      s.setOn(a0 === 'on');
      if (a0 === 'on' && (ctx.settings.values.musicVolume ?? 0.5) < 0.01) ctx.settings.set({ musicVolume: 0.5 });
      return `🎵 music ${a0}${ctx.audio.music ? '' : ' (starts with the first click / key / tap)'}`;
    }
    if (a0 === 'volume' || a0 === 'vol') {
      const v = Number(args[1]);
      if (!Number.isFinite(v)) return `music volume ${ctx.settings.values.musicVolume ?? 0.5}`;
      const c = Math.max(0, Math.min(1, v));
      ctx.settings.set({ musicVolume: c });
      return `🎵 music volume ${c}`;
    }
    if (a0 === 'mood' || a0 === 'lock') {
      const w = s.setLock(args[1] ?? 'auto');
      return w ? `🎵 music mood ${w} (changes on the next bar line)` : `error: unknown mood. ${DOC}`;
    }
    if (a0 === 'stinger' || a0 === 'hit') {
      const k = (args[1] ?? 'hit').toLowerCase();
      if (!(STINGER_KINDS as readonly string[]).includes(k)) return `error: stingers: ${STINGER_KINDS.join(' | ')}`;
      return s.stinger(k) ? `🎺 ${k} stinger` : 'error: the music is not playing (off, volume 0, or audio not started yet)';
    }
    if (a0 === 'hold' || a0 === 'hush') {
      const e = ctx.audio.music;
      if (!e) return 'error: audio not started yet';
      const v = (args[1] ?? 'on').toLowerCase();
      const on = !(v === 'off' || v === '0' || v === 'false');
      e.holdNote('command', on);
      return on ? '🎻 the music drops to one sustained string note (music hold off = back)' : '🎵 the music comes back';
    }
    if (a0 === 'victory') {
      const e = ctx.audio.music;
      if (!e) return 'error: audio not started yet';
      e.victory();
      return '🏆 victory lap armed: the next calm theme plays triumphant';
    }
    return `error: ${DOC}`;
  },
  DOC,
  { feature: NAME, aliases: ['soundtrack'] },
);

registerAgentState(NAME, () => {
  const st = sys?.state();
  if (!st) return null;
  if (!('mood' in st)) return st;
  return { on: st.on, mood: st.mood, level: st.level, bpm: st.bpm, bar: st.bar, drop: st.drop, hush: st.hush, lock: st.lock, osc: st.osc, stingers: st.stingers, lastStinger: st.lastStinger };
});

registerCodex({
  id: 'F14',
  title: 'Dynamic music',
  pitch: 'A soundtrack that builds with you and hits when it all explodes. Every note is synthesized live: warm pads on the coast, open fifths and horns in the wilds, glassy whole-tone bells in the violet forest, choirs in the mythic lands, a toy-piano bounce in the absurd ring, synthwave in the neon realm. Dive at something and the tension climbs bar by bar, cuts to silence half a second before impact… and slams in with timpani and brass when it hits. Buildings collapsing play taiko on the beat.',
  category: 'Spectacle',
  feature: NAME,
  controls: {
    pc: 'Automatic. Settings → Audio → Music (volume, 0 = off). Tab → World → Music: on/off and the mood lock (auto / calm / explore / tension / action / epic / a biome mood)',
    pad: 'Automatic. Same menus: Settings → Audio → Music, GOD → World → Music',
    phone: 'Automatic. ☰ → Settings → Audio → Music, ☰ GOD → World → Music. No HUD button',
  },
  tryIt: 'music on; director on; fly jumbo target wizard in 14',
});

registerGodItem({
  id: 'music.on', tab: 'world', section: 'Music', label: 'Music', icon: '🎵', feature: NAME, kind: 'toggle',
  get: () => !!sys?.on, set: (v) => sys?.setOn(!!v), command: 'music on',
});
registerGodItem({
  id: 'music.mood', tab: 'world', section: 'Music', label: 'Music mood', icon: '🎼', feature: NAME, kind: 'choice',
  options: LOCKS.map((w) => ({ value: w, label: w === 'auto' ? 'Auto (follows the action + biome)' : w.charAt(0).toUpperCase() + w.slice(1) })),
  get: () => sys?.lock ?? 'auto', set: (v) => sys?.setLock(String(v)), command: 'music mood tension',
});
registerGodItem({
  id: 'music.stinger', tab: 'world', section: 'Music', label: 'Play a stinger', icon: '🎺', feature: NAME, kind: 'button',
  onPress: () => sys?.stinger('drop'), command: 'music stinger drop',
});
