/**
 * G13 · Try this! scene presets (T2): a wall of ready-made disasters in the god menu (Chaos → Try this!). One tap and
 * in about two seconds you are there: the right machine, time and weather, the targets set up, the director on, a
 * 3-2-1 in slow motion, then it is yours, aimed at the best crash of your life. Remix fuses two presets (+ a chaos
 * event), the Director's pick is the remix of the day, Again repeats the last one, and every preset hides an
 * escalation: do nothing for a few seconds and it ends in destruction on its own. Your own world (director, chaos,
 * clock, weather, traffic) comes back on a reset or with the next preset.
 * presets.ts (data) · PresetRunner.ts (the run) · Remix.ts · snapshot.ts · Countdown.ts. Cards: god/tabs/trythis.ts.
 */
import type { FeatureSave } from '../../core/Save';
import type { GameContext } from '../../game/contracts';
import { registerFeature, type FeatureSystem } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex } from '../../game/registry';
import { TRY } from './config';
import { PresetRunner, type RunSpec } from './PresetRunner';
import { available, catalogue, LAUNCH_IDS, live, missing, presetById, scriptOf, type Preset } from './presets';
import { freshSeed, fuse, todaySeed, whereOf, type Fusion } from './Remix';
import type { Snapshot } from './snapshot';

const NAME = 'trythis';

/** What G01 shows for a preset (and SURPRISE ME / the Codex use). */
export interface PresetCard {
  id: string;
  title: string;
  blurb: string;
  /** What to do (the countdown's line). */
  aim: string;
  icon: string;
  gradient: [string, string];
  /** The gca command that runs it. */
  command: string;
  length: number;
  tags: readonly string[];
  /** The 6 of the launch. */
  launch: boolean;
  /** Missing features (coming soon cards; empty = runnable). */
  missing: string[];
  /** New here since you last ran it: its feature just landed, or an upgrade did (G01 shows a NEW / UPGRADED badge). */
  fresh: boolean;
  /** The dependency's version in use ("S06 stadium", "P08 dogfight"), null = the base preset. */
  upgraded: string | null;
}

export interface RemixCard {
  seed: number;
  title: string;
  icon: string;
  gradient: [string, string];
  command: string;
  a: string;
  b: string;
  chaos: string;
}

/** ctx.features.trythis (G13): G01's cards, SURPRISE ME's pool, the Codex TRY IT. */
export interface TryThisApi {
  /** Runnable presets, row order (the launch six first). */
  list(): PresetCard[];
  /** Presets whose features are not here yet (greyed "coming soon" in ?debug). */
  soon(): PresetCard[];
  /** A preset id, 'remix [seed]', 'pick' (today's Director's pick), 'again'. Report text ('error: …'). */
  run(idOrCommand: string): string;
  /** The Remix the card shows (run('remix') plays exactly this one). null with fewer than two presets. */
  peekRemix(): RemixCard | null;
  /** Today's Director's pick. */
  pick(): RemixCard | null;
  readonly last: { id: string; title: string; icon: string; command: string; gradient: [string, string] } | null;
  readonly busy: boolean;
  /** Bumps when Again / Remix change (the god menu's card cache follows it). */
  readonly version: number;
  escalate(): string;
  cancel(): string;
}

declare module '../../game/features' {
  interface FeatureMap {
    trythis: TryThisApi;
  }
}

declare module '../../core/events' {
  interface GameEvents {
    /** G13: a preset started (the warp is on its way). */
    'trythis.started': { id: string; title: string };
    /** G13: GO (control is yours). */
    'trythis.go': { id: string };
    /** G13: the hidden escalation fired (idle, force or the command). */
    'trythis.climax': { id: string; why: string };
    'trythis.cancel': { id: string };
    /** G13: your own world (director, chaos, clock, weather, traffic) is back. */
    'trythis.restored': { id: string };
  }
}

interface TrySave {
  snap: Snapshot | null;
  last: { id: string; title: string; icon: string; command: string; gradient: [string, string] } | null;
  /** Keys of the last remixes (never repeated). */
  history: string[];
  rolls: number;
  /** Preset keys (`id` / `id@upgrade`) you have seen run or that were there on your first look: the rest is NEW.
   * null = not seeded yet (the first card list seeds it with everything available, so NEW = what lands after). */
  known: string[] | null;
  /** NEW keys already announced with a toast (once each). */
  told: string[];
}

const DEFAULTS: TrySave = { snap: null, last: null, history: [], rolls: 0, known: null, told: [] };

/** The NEW key of a resolved preset: a new upgrade of a known preset is new again. */
const keyOf = (p: Preset) => (p.upgraded ? `${p.id}@${p.upgraded}` : p.id);
const cardKey = (c: PresetCard) => (c.upgraded ? `${c.id}@${c.upgraded}` : c.id);

class TryThis implements FeatureSystem, TryThisApi {
  readonly name = NAME;
  readonly runner: PresetRunner;
  private store: FeatureSave<TrySave>;
  private next: Fusion | null = null;
  private ver = 0;
  /** Driving seconds before the "new scene in Try this!" check (once per session). */
  private tellT = 8;

  constructor(private ctx: GameContext) {
    this.store = ctx.save.feature<TrySave>(NAME, DEFAULTS);
    this.runner = new PresetRunner(ctx, {
      persist: (s) => this.store.update((d) => (d.snap = s)),
      again: () => this.run('again'),
      remix: () => this.run('remix'),
    });
  }

  init(): void {
    this.runner.init(this.store.data.snap ?? null);
  }

  update(dt: number): void {
    this.runner.update(dt);
  }

  uiUpdate(realDt: number): void {
    this.runner.uiUpdate(realDt);
    if (this.tellT > 0 && this.ctx.game.state === 'driving') {
      this.tellT -= Math.min(0.1, realDt);
      if (this.tellT <= 0) this.tellNew();
    }
  }

  /** A feature landed since your last session and brought a scene (or upgraded one): say so once, where to find it. */
  private tellNew(): void {
    if (this.ctx.ui.recMode || this.runner.busy) return;
    const told = new Set(this.store.data.told ?? []);
    const fresh = this.list().filter((p) => p.fresh && !told.has(cardKey(p)));
    if (!fresh.length) return;
    this.store.update((d) => {
      d.told = [...(Array.isArray(d.told) ? d.told : []), ...fresh.map(cardKey)].slice(-200);
    });
    const f = fresh[0];
    const more = fresh.length > 1 ? ` (+${fresh.length - 1} more)` : '';
    const where = this.ctx.input.lastDevice === 'touch' ? '☰ → Chaos' : this.ctx.input.lastDevice === 'gamepad' ? 'GOD → Chaos' : 'Tab → Chaos';
    this.ctx.events.emit('toast', { text: `✨ ${f.upgraded ? 'Upgraded' : 'New'} in Try this!: ${f.icon} ${f.title}${more} · ${where}`, ms: 4500 });
  }

  dispose(): void {
    this.runner.dispose();
  }

  // ─────────────────────────────── API ───────────────────────────────
  get version(): number {
    return this.ver;
  }

  get busy(): boolean {
    return this.runner.busy;
  }

  get last(): TrySave['last'] {
    return this.store.data.last ?? null;
  }

  list(): PresetCard[] {
    const ctx = this.ctx;
    const ready = ordered(ctx).filter((p) => available(ctx, p));
    const known = this.knownSet(ready);
    return ready.map((p) => card(p, [], !known.has(keyOf(p))));
  }

  soon(): PresetCard[] {
    const ctx = this.ctx;
    return ordered(ctx).filter((p) => !available(ctx, p)).map((p) => card(p, missing(ctx, p), false));
  }

  /** The known keys; seeded with what is here on the very first look (only what lands later is NEW). */
  private knownSet(ready: Preset[]): Set<string> {
    const d = this.store.data;
    if (!Array.isArray(d.known)) {
      const keys = ready.map(keyOf);
      this.store.update((x) => (x.known = keys));
      return new Set(keys);
    }
    return new Set(d.known);
  }

  /** You ran it: no longer NEW. */
  private markKnown(p: Preset): void {
    const k = keyOf(p);
    const d = this.store.data;
    if (Array.isArray(d.known) && d.known.includes(k)) return;
    this.store.update((x) => {
      x.known = [...(Array.isArray(x.known) ? x.known : []), k].slice(-200);
    });
    this.ver++;
  }

  peekRemix(): RemixCard | null {
    if (!this.next) {
      const d = this.store.data;
      const seed = freshSeed(this.ctx, d.history, d.rolls + 1);
      this.next = fuse(this.ctx, seed);
    }
    return this.next ? remixCard(this.next, false) : null;
  }

  pick(): RemixCard | null {
    const f = fuse(this.ctx, todaySeed());
    return f ? remixCard(f, true) : null;
  }

  escalate(): string {
    return this.runner.escalate('command');
  }

  cancel(): string {
    return this.runner.cancel();
  }

  run(q: string): string {
    const w = String(q ?? '').trim().toLowerCase().split(/\s+/).filter(Boolean);
    const sub = w[0] ?? '';
    if (!sub) return 'error: preset <id> | remix [seed] | pick | again';
    if (sub === 'again' || sub === 'last' || sub === 'repeat') {
      const l = this.store.data.last;
      if (!l) return 'error: no preset yet (preset list)';
      return this.run(l.command.replace(/^preset\s+/, ''));
    }
    if (sub === 'remix' || sub === 'fuse' || sub === 'mix') {
      const i = w.indexOf('seed');
      const n = parseInt(w[i >= 0 ? i + 1 : 1] ?? '', 10);
      let f: Fusion | null;
      if (Number.isFinite(n)) f = fuse(this.ctx, Math.abs(n));
      else {
        this.peekRemix();
        f = this.next;
        this.next = null;
        this.store.update((d) => {
          d.rolls++;
          if (f) d.history = [f.key, ...d.history.filter((k) => k !== f!.key)].slice(0, Math.max(1, Number(TRY.surpriseHistory) || 5));
        });
      }
      if (!f) return this.notEnough();
      return this.start(fusionSpec(this.ctx, f, false));
    }
    if (sub === 'pick' || sub === 'daily' || sub === 'director') {
      const f = fuse(this.ctx, todaySeed());
      if (!f) return this.notEnough();
      return this.start(fusionSpec(this.ctx, f, true));
    }
    const base = presetById(w.join('-')) ?? presetById(sub);
    if (!base) return `error: no preset "${w.join(' ')}" (preset list)`;
    const p = live(this.ctx, base);
    if (!available(this.ctx, p)) {
      const m = missing(this.ctx, p);
      return `error: ${p.title} needs ${m.join(', ')} (not in this build yet)`;
    }
    const spec = presetSpec(this.ctx, p);
    if (typeof spec === 'string') return spec;
    const r = this.start(spec);
    if (!r.startsWith('error')) this.markKnown(p);
    return r;
  }

  private notEnough(): string {
    const n = this.list().length;
    return `error: remix needs two presets, ${n} available here${n ? ` (${this.list().map((p) => p.id).join(', ')})` : ''} · surprise works anywhere`;
  }

  private start(spec: RunSpec): string {
    const r = this.runner.run(spec);
    if (!r.startsWith('error')) {
      this.store.update((d) => (d.last = { id: spec.id, title: spec.title, icon: spec.icon, command: spec.command, gradient: spec.gradient }));
      this.ver++;
    }
    return r;
  }

  json(): Record<string, unknown> {
    const r = this.runner;
    const nx = this.next ? remixCard(this.next, false) : null;
    const ready = this.list();
    const upgraded: Record<string, string> = {};
    for (const p of ready) if (p.upgraded) upgraded[p.id] = p.upgraded;
    return {
      last: this.store.data.last ? { id: this.store.data.last.id, title: this.store.data.last.title, command: this.store.data.last.command } : null,
      running: r.busy ? r.json() : null,
      countdown: r.shown,
      settingsHeld: r.active,
      available: ready.map((p) => p.id),
      fresh: ready.filter((p) => p.fresh).map((p) => p.id),
      upgraded,
      soon: this.soon().map((p) => p.id),
      remix: nx ? { seed: nx.seed, title: nx.title } : null,
      runs: r.runs,
    };
  }
}

/** Row order: the launch six, then the rest of the catalogue; each preset as it runs here (upgrades applied). */
function ordered(ctx: GameContext): Preset[] {
  const all = catalogue(ctx);
  const first = LAUNCH_IDS.map((id) => all.find((p) => p.id === id)).filter((p): p is Preset => !!p);
  return [...first, ...all.filter((p) => !LAUNCH_IDS.includes(p.id))];
}

function card(p: Preset, miss: string[], fresh: boolean): PresetCard {
  return {
    id: p.id, title: p.title, blurb: p.blurb, aim: p.aim, icon: p.icon, gradient: p.gradient, command: `preset ${p.id}`, length: p.length,
    tags: p.tags, launch: LAUNCH_IDS.includes(p.id), missing: miss, fresh, upgraded: p.upgraded ?? null,
  };
}

function remixCard(f: Fusion, isPick: boolean): RemixCard {
  return {
    seed: f.seed,
    title: isPick ? `Director's pick: ${f.title}` : f.title,
    icon: isPick ? '🎬' : '🔀',
    gradient: [f.a.gradient[0], f.b.gradient[1]],
    command: isPick ? 'preset pick' : `preset remix ${f.seed}`,
    a: f.a.id,
    b: f.b.id,
    chaos: f.chaos,
  };
}

function presetSpec(ctx: GameContext, p: Preset): RunSpec | string {
  const place = scriptOf(p.place, ctx);
  if (!place) return `error: ${p.title}: no place for it here`;
  return {
    id: p.id, title: p.title, icon: p.icon, gradient: p.gradient, aim: p.aim, command: `preset ${p.id}`,
    time: p.time, weather: p.weather, place, as: p.as, alt: p.alt, exact: p.exact, speed: p.speed,
    scene: scriptOf(p.scene, ctx), vehicle: scriptOf(p.vehicle, ctx), go: scriptOf(p.go, ctx),
    climax: scriptOf(p.climax, ctx), climaxText: p.climaxText, escalateAfter: p.escalateAfter,
  };
}

/** Place, time, weather and the place's scene from A; you, your extras and the ending from B; a chaos event. */
function fusionSpec(ctx: GameContext, f: Fusion, isPick: boolean): RunSpec {
  const a = f.a;
  const b = f.b.remix;
  const c = remixCard(f, isPick);
  const extra = f.chaosTitle ? ` ${f.chaosTitle[0].toUpperCase()}${f.chaosTitle.slice(1)} joins in.` : '';
  return {
    id: isPick ? 'pick' : `remix-${f.seed}`, title: c.title, icon: c.icon, gradient: c.gradient,
    aim: `You are ${b.who} ${whereOf(a)}.${extra} Wreck it all`, command: c.command,
    time: a.time, weather: a.weather, place: scriptOf(a.place, ctx), as: b.as, alt: b.alt, exact: b.exact, speed: b.speed,
    scene: scriptOf(a.scene, ctx), vehicle: b.scene ?? '', go: '', climax: b.climax, climaxText: b.climaxText,
    chaos: f.chaos || undefined,
  };
}

let sys: TryThis | null = null;
registerFeature({
  name: NAME,
  ids: ['G13'],
  slot: 'postCamera',
  create: (ctx) => {
    sys = new TryThis(ctx);
    return sys;
  },
});

// ─────────────────────────────── Codex ───────────────────────────────
registerCodex({
  id: 'G13',
  title: 'Try this!',
  pitch: 'One tap, one perfect disaster. Ready-made scenes (a 200-car pileup in the fog, a jumbo into a titan tree, a meteor on a packed concert…): you land in the right machine at the right hour, the targets are set, 3-2-1, go. Remix fuses two of them, the Director\'s pick changes every day, and if you just watch, each one ends in destruction on its own.',
  category: 'God mode',
  feature: NAME,
  controls: {
    pc: 'Tab → Chaos → Try this! (first row) · click a card or Enter · Esc cancels the countdown · ↻ Again repeats the last one · R gives your world back',
    pad: 'GOD → Chaos (LB / RB) → Try this! · A launches · B cancels the countdown',
    phone: '☰ → Chaos → Try this! · tap a card · ✕ cancels the countdown',
  },
  actions: ['god.menu'],
  tryIt: 'preset pileup',
  caption: { pc: 'Tab → Chaos → Try this!', pad: 'GOD → Chaos → Try this!', phone: '☰ → Chaos → Try this!' },
  icon: '🎬',
});

// ─────────────────────────────── video maker ───────────────────────────────
const DOC =
  'preset list · preset <id> (pileup, titan, hero-jets, stadium-meteor, violet-dogfight, refinery, …) · preset remix [seed N] · preset pick (today\'s Director\'s pick) · ' +
  'preset again · preset escalate (the climax now) · preset cancel (during the countdown) · preset stop (end it, your world back) · preset status — ' +
  'TRY THIS!: a ready-made disaster in ~2 s (warp, machine, hour, weather, targets, director, a 3-2-1 in slow motion); every preset ends in destruction on its own if you just watch';

function listText(): string {
  const s = sys;
  if (!s) return 'error: Try this! is off (?no=trythis)';
  const ctx = gctx;
  const lines = s.list().map((p) => {
    const base = presetById(p.id);
    const pr = base && ctx ? live(ctx, base) : null;
    const tag = p.fresh ? (p.upgraded ? ' · ✨ UPGRADED' : ' · ✨ NEW') : '';
    return `${p.icon} ${p.id} · ${p.title} · ~${p.length} s${pr ? ` · ${whereOf(pr)}` : ''}${p.upgraded ? ` · with ${p.upgraded}` : ''}${tag}`;
  });
  const soon = s.soon().map((p) => `   ${p.icon} ${p.id} · ${p.title} · needs ${p.missing.join(', ')}`);
  const rx = s.peekRemix();
  const pk = s.pick();
  return [
    `${lines.length} ready:`,
    ...lines,
    rx ? `🔀 remix → ${rx.title} (${rx.command})` : '🔀 remix: needs two presets',
    pk ? `🎬 pick → ${pk.title}` : '',
    soon.length ? `coming soon (${soon.length}):` : '',
    ...soon,
  ].filter(Boolean).join('\n');
}

let gctx: GameContext | null = null;
registerAgentCommand(
  'preset',
  (args, _raw, ctx) => {
    gctx = ctx;
    const s = sys;
    if (!s) return 'error: Try this! is off (?no=trythis)';
    const sub = args[0] ?? 'list';
    if (sub === 'list' || sub === 'ls' || sub === '') return listText();
    if (sub === 'status' || sub === 'state') return JSON.stringify(s.json());
    if (sub === 'escalate' || sub === 'climax') return s.escalate();
    if (sub === 'cancel') return s.cancel();
    if (sub === 'stop' || sub === 'restore' || sub === 'end') {
      s.runner.stop('command', true);
      ctx.ui.fade(() => s.runner.giveBack(true));
      return 'preset stopped · your world comes back behind a fade';
    }
    return s.run(args.join(' '));
  },
  DOC,
  { feature: NAME, aliases: ['presets', 'trythis'] },
);

registerAgentState(NAME, () => (sys ? sys.json() : { available: [] }));
