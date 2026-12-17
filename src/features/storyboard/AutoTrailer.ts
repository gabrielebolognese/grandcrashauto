import type { GameContext } from '../../game/contracts';
import { SB } from './config';
import { emptyBoard, type Beat, type Board } from './model';

/**
 * T2-N06 · "Make me a trailer" + the demo boards. The moment log keeps the big things of the last minutes (ABSOLUTE
 * positions: blasts, meteors, plane crashes, falling giants, collapses, tornadoes, crash landings, the places you
 * teleported to), merged per 3 s / 60 m; auto() picks the biggest with distinct kinds, restages them as beats in the
 * order they happened, with generated titles ("THIS WINTER… ONE CAR… VS THE SKY").
 */

export type MomentKind = 'meteor' | 'blast' | 'nuke' | 'explosion' | 'plane' | 'giant' | 'collapse' | 'tornado' | 'chaos' | 'crash' | 'eruption';

interface Moment {
  t: number;
  kind: MomentKind;
  ax: number;
  az: number;
  score: number;
  live: boolean;
}

const RING = 48;
type V = { x: number; y: number; z: number };
const posOf = (e: unknown): V | null => {
  const p = (e as { position?: Partial<V> } | null)?.position;
  return p && Number.isFinite(p.x) && Number.isFinite(p.z) ? (p as V) : null;
};

export class MomentLog {
  private readonly ring: Moment[] = [];
  private i = 0;
  private offs: (() => void)[] = [];
  lastPlace: { ax: number; az: number; name: string; t: number } | null = null;

  constructor(private readonly ctx: GameContext) {
    for (let k = 0; k < RING; k++) this.ring.push({ t: 0, kind: 'blast', ax: 0, az: 0, score: 0, live: false });
    const on = (n: string, fn: (e: unknown) => void) => this.offs.push(ctx.events.on(n as 'explosion', fn as never));
    on('explosion', (e) => {
      const r = Number((e as { radius?: unknown }).radius);
      this.add('explosion', e, 0.5 + (Number.isFinite(r) ? r / 15 : 0.3));
    });
    on('blast', (e) => {
      const tier = String((e as { tier?: unknown }).tier ?? '');
      const sc = tier === 'nuke' ? 3 : tier === 'huge' ? 2 : tier === 'large' ? 1.3 : tier === 'medium' ? 0.8 : 0.4;
      this.add(tier === 'nuke' ? 'nuke' : 'blast', e, sc);
    });
    on('meteorImpact', (e) => this.add('meteor', e, 2.4));
    on('planeImpact', (e) => {
      const o = String((e as { outcome?: unknown }).outcome ?? '');
      if (o === 'groundCrash' || o === 'waterCrash' || o === 'building') this.add('plane', e, 1.8);
    });
    on('planeExplosion', (e) => this.add('plane', e, String((e as { kind?: unknown }).kind) === 'total' ? 1.6 : 0.9));
    on('giantImpact', (e) => this.add('giant', e, 2.6));
    on('bigMoment', (e) => {
      const k = String((e as { kind?: unknown }).kind ?? '');
      const sc = Number((e as { score?: unknown }).score);
      const kind: MomentKind = /collapse|tower|fell/.test(k) ? 'collapse' : /tornado/.test(k) ? 'tornado' : /erupt|volcano/.test(k) ? 'eruption' : 'chaos';
      this.add(kind, e, Number.isFinite(sc) ? sc : 1.2);
    });
    on('chaosEvent', (e) => this.add('chaos', e, 1));
    on('damage.destroyed', (e) => {
      const size = Number((e as { size?: unknown }).size);
      if (size >= 12) this.add('collapse', e, 0.8 + size / 40);
    });
    on('stunt', (e) => {
      if (String((e as { kind?: unknown }).kind) !== 'crashLanding' || ctx.game.mode !== 'car') return;
      this.add('crash', { position: ctx.vehicle.state.position }, 1);
    });
    on('teleport.arrived', (e) => {
      const m = e as { ax?: unknown; az?: unknown; id?: unknown };
      const ax = Number(m.ax);
      const az = Number(m.az);
      if (Number.isFinite(ax) && Number.isFinite(az)) this.lastPlace = { ax, az, name: String(m.id ?? ''), t: performance.now() / 1000 };
    });
  }

  private add(kind: MomentKind, e: unknown, score: number): void {
    const p = posOf(e);
    if (!p || !(score > 0)) return;
    const off = this.ctx.origin.offset;
    const ax = p.x + off.x;
    const az = p.z + off.z;
    const t = performance.now() / 1000;
    // merge with a recent one nearby (a blast's own explosion events, a shower's rocks)
    for (const m of this.ring) {
      if (!m.live || t - m.t > 3) continue;
      const dx = m.ax - ax;
      const dz = m.az - az;
      if (dx * dx + dz * dz < 3600) {
        if (score > m.score) {
          m.score = score;
          m.kind = kind;
        }
        return;
      }
    }
    const m = this.ring[this.i];
    this.i = (this.i + 1) % RING;
    m.t = t;
    m.kind = kind;
    m.ax = ax;
    m.az = az;
    m.score = score;
    m.live = true;
  }

  /** Live moments within the window (newest last). */
  recent(windowS: number): Moment[] {
    const now = performance.now() / 1000;
    return this.ring.filter((m) => m.live && now - m.t <= windowS).sort((a, b) => a.t - b.t);
  }

  get count(): number {
    return this.recent(SB.autoWindow).length;
  }

  dispose(): void {
    for (const o of this.offs) o();
    this.offs = [];
  }
}

const VILLAIN: Record<MomentKind, string> = {
  meteor: 'THE SKY', blast: 'THE BOMB', nuke: 'THE BOMB', explosion: 'EVERYTHING', plane: 'A JUMBO JET', giant: 'A GIANT', collapse: 'THE CITY',
  tornado: 'A TORNADO', chaos: 'THE WORLD', crash: 'GRAVITY', eruption: 'A VOLCANO',
};
const MIDDLE: Record<MomentKind, string> = {
  meteor: 'THE SKY IS FALLING', blast: 'EVERYTHING BURNS', nuke: 'NOTHING SURVIVES', explosion: 'NO BRAKES', plane: 'NO RUNWAY', giant: 'TIMBER',
  collapse: 'NOTHING STAYS STANDING', tornado: 'THE WIND HAS A NAME', chaos: 'THE WORLD FIGHTS BACK', crash: 'GRAVITY ALWAYS WINS', eruption: 'THE GROUND IS ANGRY',
};
const OPENERS = ['THIS WINTER…', 'IN A WORLD WITHOUT BRAKES…', 'THIS SUMMER…', 'ONE DAY…', 'COMING SOON…'];

function heroWord(ctx: GameContext): string {
  const id = ctx.control.active?.id ?? 'car';
  if (id.startsWith('plane') || id.startsWith('jet')) return 'ONE PILOT';
  if (id.startsWith('hero')) return 'ONE HERO';
  if (id === 'foot') return 'ONE MAN';
  if (id.startsWith('heli')) return 'ONE CHOPPER';
  return 'ONE CAR';
}

/** A moment → a beat restaging it at its ABSOLUTE spot. */
function beatOf(m: Moment, t: number): Beat {
  const where = { k: 'at' as const, ax: Math.round(m.ax), az: Math.round(m.az) };
  const j = SB.autoJitter;
  switch (m.kind) {
    case 'meteor':
      return { t, dur: 4.5, cmd: 'meteor big {at} in 2.5', where, cam: 'anticipation', impact: true, r: 90, jitter: j, label: '☄ Meteor' };
    case 'nuke':
      return { t, dur: 3.5, cmd: 'blast nuke {at}', where, cam: 'wide', slow: 0.4, r: 300, label: '☢ Nuke' };
    case 'blast':
      return { t, dur: 3, cmd: 'blast huge {at}', where, cam: 'wide', slow: 0.35, r: 60, jitter: j, label: '💥 Blast' };
    case 'explosion':
      return { t, dur: 2.5, cmd: 'blast medium {at}', where, cam: 'orbit', slow: 0.3, r: 25, jitter: j, label: '💥 Boom' };
    case 'plane':
      return { t, dur: 5, cmd: 'chaos event skyfall jumbo {at}', where, cam: 'wide', impact: true, r: 110, label: '✈ Jumbo down' };
    case 'giant':
    case 'collapse':
      return { t, dur: 3.5, cmd: 'damage blast {at} r 30 power 25', where, cam: 'worm', slow: 0.35, r: 60, label: '🏚 Collapse' };
    case 'tornado':
      return { t, dur: 4, cmd: 'tornado big {at}', where, cam: 'wide', r: 150, label: '🌪 Tornado' };
    case 'eruption':
      return { t, dur: 4, cmd: 'meteor giant {at} in 2', where, cam: 'wide', impact: true, r: 200, label: '🌋 Fire from the sky' };
    case 'crash':
      return { t, dur: 3, cmd: 'spawn car x10 sky {at}', where, cam: 'top', r: 30, jitter: j, label: '🚗 Cars rain' };
    default:
      return { t, dur: 3.5, cmd: 'meteors shower count 8 radius 150 for 6 {at}', where, cam: 'wide', r: 150, jitter: j, label: '☄ Shower' };
  }
}

/** "Make me a trailer": a board from the big moments of the last minutes (null when there were none). */
export function autoBoard(ctx: GameContext, log: MomentLog, seed: number): Board | null {
  const all = log.recent(SB.autoWindow);
  if (!all.length) return null;
  // the biggest, distinct kinds first, then the next biggest
  const byScore = [...all].sort((a, b) => b.score - a.score);
  const picked: Moment[] = [];
  const kinds = new Set<string>();
  for (const m of byScore) {
    if (picked.length >= SB.autoMoments) break;
    if (!kinds.has(m.kind)) {
      kinds.add(m.kind);
      picked.push(m);
    }
  }
  for (const m of byScore) {
    if (picked.length >= Math.min(SB.autoMoments, 4)) break;
    if (!picked.includes(m)) picked.push(m);
  }
  picked.sort((a, b) => a.t - b.t);
  const top = byScore[0].kind;
  const b = emptyBoard(`${heroWord(ctx)} VS ${VILLAIN[top]}`);
  let t = 0;
  b.beats.push({ t, dur: 2.6, cmd: '', where: { k: 'none' }, cam: 'orbit', title: OPENERS[Math.abs(seed) % OPENERS.length], style: 'trailer' });
  t += 2.6;
  const mid = Math.floor(picked.length / 2);
  picked.forEach((m, i) => {
    if (i === mid && picked.length > 1) {
      b.beats.push({ t, dur: 2.2, cmd: '', where: { k: 'none' }, cam: 'hold', title: MIDDLE[m.kind], style: 'trailer' });
      t += 2.2;
    }
    const beat = beatOf(m, t);
    b.beats.push(beat);
    t += beat.dur;
  });
  b.beats.push({ t, dur: 3, cmd: '', where: { k: 'none' }, cam: 'orbit', title: b.name, style: 'trailer' });
  if (t + 3 > 60) b.beats = b.beats.filter((x) => x.t + x.dur <= 60);
  return b;
}

// ─────────────────────────────── demo boards ───────────────────────────────
export const DEMOS = ['sky', 'highway', 'neon'] as const;
export type DemoId = (typeof DEMOS)[number];

const ahead = (d: number) => ({ k: 'ahead' as const, d });
const none = { k: 'none' as const };

export function demoBoard(ctx: GameContext, id: DemoId): Board {
  if (id === 'sky') {
    const b = emptyBoard('IT CAME FROM THE SKY');
    const t = ctx.commands.findTarget(['downtown']);
    if (t) Object.assign(b.setup, { ax: Math.round(t.x), az: Math.round(t.z), name: t.name, alt: 'ground', heading: 0 });
    Object.assign(b.setup, { time: 18.6, weather: 'clear', as: 'car' });
    b.beats = [
      { t: 0, dur: 3, cmd: '', where: ahead(250), cam: 'wide', r: 120, title: 'IT CAME FROM THE SKY', style: 'trailer' },
      { t: 3, dur: 4, cmd: 'meteor big {at} in 2.5', where: ahead(300), cam: 'anticipation', impact: true, r: 90, jitter: 30, label: '☄ First rock' },
      { t: 7, dur: 4, cmd: 'meteors shower count 10 radius 250 for 8 {at}', where: ahead(450), cam: 'wide', r: 220, label: '☄ Shower' },
      { t: 11, dur: 3, cmd: 'damage blast {at} r 30 power 25', where: ahead(220), cam: 'worm', slow: 0.3, r: 60, jitter: 20, label: '🏚 The tower falls' },
      { t: 14, dur: 3, cmd: 'blast huge {at}', where: ahead(350), cam: 'wide', slow: 0.35, r: 70, label: '💥 Downtown' },
      { t: 17, dur: 3, cmd: '', where: none, cam: 'orbit', title: 'THIS WINTER', style: 'trailer' },
    ];
    return b;
  }
  if (id === 'highway') {
    const b = emptyBoard('LAST EXIT');
    Object.assign(b.setup, { time: 17.2, weather: 'storm', as: 'car' });
    b.beats = [
      { t: 0, dur: 2.5, cmd: 'turbo 3', where: none, cam: 'track', title: 'LAST EXIT', style: 'newsreel' },
      { t: 2.5, dur: 3, cmd: 'spawn car x10 line moving toward {at}', where: ahead(160), cam: 'anticipation', r: 40, label: '🚗 Oncoming wall' },
      { t: 5.5, dur: 4, cmd: 'tornado big {at}', where: ahead(420), cam: 'wide', r: 160, label: '🌪 Tornado' },
      { t: 9.5, dur: 4.5, cmd: 'meteor giant {at} in 3', where: ahead(700), cam: 'anticipation', impact: true, r: 160, label: '☄ Giant rock' },
      { t: 14, dur: 3, cmd: 'blast nuke {at}', where: ahead(1600), cam: 'wide', slow: 0.4, r: 400, label: '☢ The end' },
      { t: 17, dur: 3, cmd: '', where: none, cam: 'orbit', title: 'NO WAY BACK', style: 'newsreel' },
    ];
    return b;
  }
  const b = emptyBoard('NEON NIGHT');
  Object.assign(b.setup, { time: 23, weather: 'rain' });
  b.beats = [
    { t: 0, dur: 3, cmd: '', where: none, cam: 'orbit', title: 'NEON NIGHT', style: 'neon' },
    { t: 3, dur: 2.5, cmd: 'lightning strike {xz}', where: ahead(120), cam: 'worm', r: 40, jitter: 15, label: '⚡ Strike' },
    { t: 5.5, dur: 3, cmd: 'spawn car x8 ring {at}', where: ahead(80), cam: 'top', r: 30, label: '🚗 Ring of cars' },
    { t: 8.5, dur: 2, cmd: 'blast medium {at}', where: ahead(80), cam: 'orbit', slow: 0.3, r: 30, jitter: 8, label: '💥 Boom' },
    { t: 10.5, dur: 3, cmd: 'lightning burst 6', where: ahead(150), cam: 'wide', r: 120, label: '⚡ Burst' },
    { t: 13.5, dur: 4, cmd: 'meteor big {at} in 2', where: ahead(200), cam: 'anticipation', impact: true, r: 90, label: '☄ Rock' },
    { t: 17.5, dur: 3, cmd: '', where: none, cam: 'wide', title: 'THE CITY NEVER SLEEPS', style: 'neon' },
  ];
  return b;
}
