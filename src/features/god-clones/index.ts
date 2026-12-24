/**
 * Y12 · Clone army (feature 'clones', folder god-clones, slot postVehicle). A hundred of you: the ki hero or your own
 * character blink in round you in a ring and go for a target (the crosshair, a map pick, a place): hero clones fly in
 * a loose V and rain ki blasts, dive punches, uppercuts and Nova Beams on a city; character clones charge on foot and
 * throw themselves at cars and people. Finale: the swarm spirals into one Sky Orb (H07) / the horde piles up.
 * G04 spawnables `clones.hero` / `clones.me` (U repeats the last army at the crosshair), god Spawn tab ▸ Clone army,
 * the CLONES chip on phones (tap = finale, hold = dismiss), command `clones …`, gca.json().features.clones.
 */
import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registerFeature, type FeatureSystem } from '../../game/features';
import type { HudButtonHandle } from '../../game/contracts';
import { registerAgentCommand, registerAgentState, registerCodex, registerSpawnable, type SpawnAt, type SpawnHandle } from '../../game/registry';
import { registerMapAction } from '../../ui/map/actions';
import { skyPlanes } from '../hero/planeHit';
import { Army, type ArmyKind, type Behaviour } from './Army';
import { CLONES } from './config';

const NAME = 'clones';

/** Public API (ctx.features.clones). */
export interface ClonesApi {
  readonly alive: boolean;
  readonly count: number;
  readonly phase: string;
  readonly kind: ArmyKind;
  readonly behaviour: Behaviour;
  /** Bumps on start / end / finale / dismiss (god menu cards). */
  readonly version: number;
  /** The saved god-menu options (count, behaviour). */
  readonly opts: { count: number; behaviour: Behaviour };
  setOpt(key: 'count' | 'behaviour', v: number | string): void;
  maxCount(): number;
  command(args: string[]): string;
  finale(): string;
  dismiss(instant?: boolean): string;
  /** T2-N18 war table: the army's mean position (LOCAL) into out; false = no army. */
  centreOf?(out: THREE.Vector3): boolean;
  /** T2-N18: the army charges a LOCAL point (attack), or guards you (guard). Report text. */
  orderAt?(p: THREE.Vector3 | null, name: string, behaviour: Behaviour): string;
}

declare module '../../game/features' {
  interface FeatureMap {
    clones: ClonesApi;
  }
}

interface Pending {
  kind: ArmyKind;
  count: number;
  behaviour: Behaviour;
  target: THREE.Vector3 | null;
  name: string;
}

const _v = new THREE.Vector3();
const _w = new THREE.Vector3();

class ClonesSystem implements FeatureSystem, ClonesApi {
  readonly name = NAME;
  readonly army: Army;
  private offs: (() => void)[] = [];
  private save: { data: { count: number; behaviour: Behaviour }; update(fn: (d: { count: number; behaviour: Behaviour }) => void): void } | null = null;
  private pending: Pending | null = null;
  private lastSpawn = -1e9;
  private chip: HudButtonHandle | null = null;
  private chipN = -1;
  private chipT = 0;

  constructor(private readonly ctx: GameContext) {
    this.army = new Army(ctx);
    try {
      this.chip = ctx.ui.addButton({
        id: `${NAME}.chip`,
        slot: 'chip',
        label: 'CLONES',
        icon: '👥',
        modes: 'all',
        touchOnly: true,
        priority: 5,
        visible: () => this.army.alive,
        onPress: () => this.toast(this.army.phase === 'pile' || this.army.phase === 'finale' ? this.army.dismiss() : this.army.finale()),
        onLongPress: () => this.toast(this.army.dismiss()),
        longPressMs: 500,
      });
    } catch {
      this.chip = null;
    }
  }

  init(): void {
    const ctx = this.ctx;
    this.save = ctx.save.feature(NAME, { count: 60, behaviour: 'attack' as Behaviour });
    this.army.init();
    const ev = ctx.events;
    this.offs.push(
      ev.on('originShift', ({ delta }) => this.army.shift(delta.x, delta.z)),
      ev.on('explosion', (e) => this.army.onBlast(e.position, e.radius)),
      ev.on('resetRequested', (e) => void (e.keepScene || this.army.dismiss(true))),
      ev.on('carReset', (e) => {
        if (!e.keepScene && this.ctx.game.mode === 'car') this.army.dismiss(true);
      }),
      ev.on('physicsBudget.cleanup', () => this.army.dismiss(true)),
    );
  }

  dispose(): void {
    for (const f of this.offs) f();
    this.offs = [];
    this.army.dispose();
    this.chip?.remove();
    this.chip = null;
  }

  update(dt: number): void {
    this.army.update(dt);
  }

  uiUpdate(realDt: number): void {
    // the phone chip shows how many are out there
    this.chipT -= realDt;
    if (this.chipT > 0 || !this.chip) return;
    this.chipT = 0.25;
    const n = this.army.alive ? this.army.count : 0;
    if (n !== this.chipN) {
      this.chipN = n;
      this.chip.setLabel(n ? `CLONES ${n}` : 'CLONES');
    }
  }

  // ── ClonesApi ──
  get alive(): boolean {
    return this.army.alive;
  }
  get count(): number {
    return this.army.count;
  }
  get phase(): string {
    return this.army.phase;
  }
  get kind(): ArmyKind {
    return this.army.kind;
  }
  get behaviour(): Behaviour {
    return this.army.behaviour;
  }
  get version(): number {
    return this.army.version;
  }
  get opts(): { count: number; behaviour: Behaviour } {
    return this.save?.data ?? { count: 60, behaviour: 'attack' };
  }
  setOpt(key: 'count' | 'behaviour', v: number | string): void {
    this.save?.update((d) => {
      if (key === 'count') d.count = Math.max(CLONES.min, Math.min(CLONES.max, Math.round(Number(v) || 60)));
      else d.behaviour = v === 'guard' ? 'guard' : 'attack';
    });
  }
  maxCount(): number {
    return this.army.maxCount();
  }
  finale(): string {
    return this.army.finale();
  }
  dismiss(instant = false): string {
    return this.army.dismiss(instant);
  }

  private toast(text: string): void {
    this.ctx.events.emit('toast', { text: text.startsWith('error:') ? `⚠ ${text.slice(6).trim()}` : `👥 ${text}`, ms: 2200 });
  }

  // ── G04 spawnables: one army per spawn (a multi-spawn makes ONE army) ──
  spawnArmy(kind: ArmyKind, at: SpawnAt): SpawnHandle | null {
    const now = performance.now();
    if (now - this.lastSpawn < 400) return null;
    this.lastSpawn = now;
    const p = this.pending;
    this.pending = null;
    const o = this.opts;
    let target: THREE.Vector3 | null;
    if (p?.target) target = p.target;
    else if (at.how === 'front' || at.how === 'command') target = this.army.crosshair(_v);
    else target = _v.copy(at.position);
    const rep = this.army.start({
      kind: p?.kind ?? kind,
      count: Math.min(this.army.maxCount(), p?.count ?? o.count),
      behaviour: p?.behaviour ?? o.behaviour,
      target,
      name: p?.name ?? (at.how === 'map' ? 'map pick' : at.how === 'crosshair' ? 'crosshair' : ''),
    });
    if (rep.startsWith('error')) {
      this.toast(rep);
      return null;
    }
    if (!p) this.toast(rep);
    const serial = this.army.stats.armies;
    const army = this.army;
    return {
      get alive() {
        return army.alive && army.stats.armies === serial;
      },
      get position() {
        return army.alive && army.stats.armies === serial ? army.target : null;
      },
      despawn() {
        if (army.alive && army.stats.armies === serial) army.dismiss(true);
      },
    };
  }

  // ── the `clones` command ──
  centreOf(out: THREE.Vector3): boolean {
    return this.army.centreOf(out);
  }

  orderAt(p: THREE.Vector3 | null, name: string, behaviour: Behaviour): string {
    const a = this.army;
    if (!a.alive) return 'error: no clone army';
    a.retarget(p, name, behaviour);
    return `${a.count} clones ${behaviour === 'guard' ? 'guard you' : `charge ${name}`}`;
  }

  command(args: string[]): string {
    const a = this.army;
    const w = args[0] ?? 'status';
    if (w === 'status' || w === 'json') return this.status();
    if (w === 'off' || w === 'clear' || w === 'remove') return a.dismiss(true);
    if (w === 'dismiss' || w === 'bye' || w === 'salute') return a.dismiss(false);
    if (w === 'finale' || w === 'orb' || w === 'pile') return a.finale();
    if (w === 'help') return HELP;
    if (w === 'guard' && a.alive && args.length === 1) {
      a.retarget(null, 'you', 'guard');
      return `${a.count} clones guard you`;
    }
    if ((w === 'charge' || w === 'attack') && a.alive) {
      const t = this.resolveTarget(args.slice(1), _w);
      if (typeof t === 'string') return t;
      a.retarget(_w, t, 'attack');
      return `${a.count} clones ${w} ${t}`;
    }
    // spawn: clones [n] [hero|me] [attack|charge|guard] [at] <target…>
    let n = NaN;
    let kind: ArmyKind | null = null;
    let beh: Behaviour | null = null;
    const rest: string[] = [];
    let i = 0;
    for (; i < args.length; i++) {
      const x = args[i];
      if (/^x?\d+$/.test(x) && Number.isNaN(n)) n = parseInt(x.replace('x', ''), 10);
      else if (x === 'hero' || x === 'heroes' || x === 'ki') kind = 'hero';
      else if (x === 'me' && !kind) kind = 'me';
      else if (x === 'character' || x === 'characters' || x === 'mine' || x === 'my') kind = 'me';
      else if (x === 'attack' || x === 'charge') beh = 'attack';
      else if (x === 'guard') beh = 'guard';
      else if (x === 'at') {
        i++;
        break;
      } else break;
    }
    for (; i < args.length; i++) rest.push(args[i]);
    if (!kind) kind = w === 'charge' ? 'me' : 'hero';
    const count = Math.max(1, Math.min(a.maxCount(), Number.isNaN(n) ? (kind === 'me' ? 40 : this.opts.count) : n));
    const behaviour = beh ?? 'attack';
    let target: THREE.Vector3 | null = null;
    let name = 'crosshair';
    if (behaviour !== 'guard') {
      const t = this.resolveTarget(rest, _w);
      if (typeof t === 'string') return t;
      target = _w.clone();
      name = t;
    } else name = 'you';
    // through G04 so U repeats it (and `despawn all` / the cap know it)
    const sp = this.ctx.features.spawn;
    if (sp && target) {
      this.pending = { kind, count, behaviour, target, name };
      const off = this.ctx.origin.offset;
      const r = sp.spawnItem(`${NAME}.${kind}`, { how: 'at', at: { ax: target.x + off.x, az: target.z + off.z }, quiet: true });
      const ok = !r.startsWith('error') && a.alive;
      this.pending = null;
      if (ok) return `${count} ${kind === 'hero' ? 'hero' : 'character'} clones → ${name}`;
    }
    this.lastSpawn = -1e9;
    return a.start({ kind, count, behaviour, target, name });
  }

  /** Target words → a LOCAL point in `out` and its name, or an error. */
  private resolveTarget(words: string[], out: THREE.Vector3): string {
    const ctx = this.ctx;
    const a = this.army;
    const ws = words.filter((x) => x !== 'at' && x !== 'the');
    if (!ws.length || ws[0] === 'crosshair' || ws[0] === 'aim') {
      a.crosshair(out);
      return 'crosshair';
    }
    const h = ctx.control.handoff();
    const P = h.position;
    if (ws[0] === 'me' || ws[0] === 'here' || ws[0] === 'player') {
      out.copy(P);
      return 'you';
    }
    const what = ws.join(' ');
    if (ws[0] === 'nearest' || ws[0] === 'closest') {
      const k = ws[1] ?? 'car';
      if (/^(car|cars|traffic|vehicle|vehicles|jam|truck|bus)$/.test(k)) {
        const hits: import('../damage/types').DestructibleHandle[] = [];
        const n = ctx.damage?.query(P, 600, hits, ['vehicle']) ?? 0;
        let best = -1, bd = Infinity;
        for (let i = 0; i < n; i++) {
          const c = hits[i].spec.center;
          const d = c.distanceToSquared(P);
          if (d > 16 && d < bd) {
            bd = d;
            best = i;
          }
        }
        if (best < 0) return 'error: no cars within 600 m';
        const b = hits[best].spec.pushBody;
        if (b) {
          const t = b.translation();
          out.set(t.x, t.y, t.z);
        } else out.copy(hits[best].spec.center);
        return `the nearest ${k === 'traffic' || k === 'jam' ? 'traffic' : 'car'}`;
      }
      if (/^(plane|planes|jet|jumbo)$/.test(k)) {
        let bd = Infinity;
        for (const p of skyPlanes(ctx)) {
          if (p.gone) continue;
          const d = p.pos.distanceToSquared(P);
          if (d < bd) {
            bd = d;
            out.copy(p.pos);
          }
        }
        return bd < Infinity ? 'the nearest plane' : 'error: no plane in the sky';
      }
      if (/^(person|people|crowd|man|woman)$/.test(k)) {
        const d = ctx.npcs.nearestPerson?.(P.x, P.y, P.z, 400, 0, 1, -2, out) ?? -1;
        return d >= 0 ? 'the nearest people' : 'error: nobody within 400 m';
      }
    }
    if (ws[0] === 'tallest' || what === 'tower' || what === 'tallest tower') {
      const hits: import('../damage/types').DestructibleHandle[] = [];
      const n = ctx.damage?.query(P, 1500, hits, ['building', 'structure']) ?? 0;
      let best = -1, top = -Infinity;
      for (let i = 0; i < n; i++) {
        const s = hits[i].spec;
        const t = s.center.y + (s.half ? s.half.y : (s.height ?? 0) * 0.5);
        if (t > top && !hits[i].dead) {
          top = t;
          best = i;
        }
      }
      if (best >= 0) {
        out.copy(hits[best].spec.center);
        out.y = top * 0.7 + hits[best].spec.center.y * 0.3;
        return 'the tallest tower';
      }
    }
    // absolute X Z
    if (ws.length >= 2 && /^-?\d+(\.\d+)?$/.test(ws[0]) && /^-?\d+(\.\d+)?$/.test(ws[1])) {
      const off = ctx.origin.offset;
      out.set(parseFloat(ws[0]) - off.x, 0, parseFloat(ws[1]) - off.z);
      out.y = ctx.commands.aimAt(parseFloat(ws[0]), parseFloat(ws[1])) ?? groundY(ctx, out);
      return `${ws[0]} ${ws[1]}`;
    }
    const t = ctx.commands.findTarget(ws);
    if (!t) return `error: no place called "${what}" (try: crosshair, downtown, nearest traffic, tallest tower, X Z)`;
    const off = ctx.origin.offset;
    out.set(t.x - off.x, 0, t.z - off.z);
    out.y = ctx.commands.aimAt(t.x, t.z) ?? groundY(ctx, out);
    return t.name || what;
  }

  status(): string {
    return JSON.stringify(this.state());
  }

  state(): Record<string, unknown> {
    const a = this.army;
    return {
      count: a.alive ? a.count : 0,
      state: a.phase,
      kind: a.kind,
      behaviour: a.behaviour,
      attacking: a.alive ? a.attacking : 0,
      down: a.alive ? a.down : 0,
      beams: a.beamsOn,
      blastsPerS: a.blastsPerSecond,
      target: a.alive ? a.targetName : '',
      max: a.maxCount(),
      stats: { ...a.stats },
    };
  }
}

function groundY(ctx: GameContext, p: THREE.Vector3): number {
  try {
    const g = ctx.world.groundHeightAt(p.x, p.z);
    return Number.isFinite(g) ? g : 0;
  } catch {
    return 0;
  }
}

const HELP =
  'clones <n> hero|me [attack|charge|guard] [at <target>] · clones charge <target> · clones guard · clones finale · clones dismiss · clones off · clones status (targets: crosshair, a place, nearest traffic|car|plane|people, tallest tower, X Z)';

let sys: ClonesSystem | null = null;

registerFeature({
  name: NAME,
  ids: ['Y12'],
  slot: 'postVehicle',
  create: (ctx) => {
    sys = new ClonesSystem(ctx);
    ctx.features.clones = sys;
    return sys;
  },
});

registerSpawnable({
  id: `${NAME}.hero`,
  name: 'Hero clone army',
  icon: '🦸',
  group: 'Clone army',
  feature: NAME,
  cost: { bodies: 0, draws: 3 },
  footprint: 20,
  spawn: (at) => sys?.spawnArmy('hero', at) ?? null,
});
registerSpawnable({
  id: `${NAME}.me`,
  name: 'My character army',
  icon: '🧍',
  group: 'Clone army',
  feature: NAME,
  cost: { bodies: 0, draws: 1 },
  footprint: 20,
  spawn: (at) => sys?.spawnArmy('me', at) ?? null,
});

registerAgentCommand('clones', (args) => (sys ? sys.command(args) : 'error: the clone army is off'), HELP, { feature: NAME, aliases: ['clonearmy', 'army'] });

registerAgentState(NAME, () => (sys ? sys.state() : null));

// U02: a map spot / place card → send the army there (a live army is retargeted, else a hero army spawns round you)
registerMapAction({
  id: `${NAME}.here`,
  label: (_t, ctx) => (ctx.features.clones?.alive ? 'Send the clones here' : 'Clone army here'),
  icon: '👥',
  targets: ['place', 'ground'],
  feature: NAME,
  order: 40,
  aliases: ['clones'],
  toast: 'all',
  doc: 'send the live clone army there, else spawn a hero clone army (god-menu count) round you to attack it',
  run: (t) => {
    const s = sys;
    if (!s) return 'error: the clone army is off';
    const xz = [String(Math.round(t.ax)), String(Math.round(t.az))];
    return s.command(s.alive ? ['charge', ...xz] : [String(Math.min(s.maxCount(), s.opts.count)), 'hero', 'at', ...xz]);
  },
});

registerCodex({
  id: 'Y12',
  title: 'Clone army',
  pitch: 'Spawn 100 copies of the hero or your character and send them into a city.',
  category: 'God mode',
  feature: NAME,
  controls: {
    pc: 'Tab → Spawn → Clone army: Hero clone army / My character army (count + behaviour cards, the Where chip = crosshair or map) · U repeats the last army at the crosshair · Tab → Spawn → Clone army → Finale / Dismiss',
    pad: 'GOD → Spawn → Clone army, A spawns (Where chip: crosshair / map) · AGAIN repeats it · Finale / Dismiss cards in the same group',
    phone: '☰ GOD → Spawn → Clone army (count max 40) · the CLONES chip in the top bar: tap = Finale, hold = Dismiss',
  },
  tryIt: 'sunset; hero at downtown agl 400; wait 2; clones 60 hero at tallest tower; wait 14; clones finale',
});
