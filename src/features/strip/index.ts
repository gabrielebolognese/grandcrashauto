/**
 * T5-N04 · Jackpot Strip (feature `strip`, slot postVehicle, `ctx.features.strip`): a 3 km neon boulevard in the red
 * desert with eight collapsible casino towers (the Crown, the Sail, the Corkscrew, the Dice Stack, the Jukebox, the
 * Comet, the Liner, the One-Armed Giant), twelve neon signs that fall across the lanes, a slot-machine skyscraper that
 * spills coins, a 9 m roulette ball on a spinning roundabout and a dancing-water lake at the bottom of the grade.
 * Files: site.ts (pure placement core, country-road keep-out) · gen.ts (S01 type, pad, spur gates, frames) ·
 * layout.ts · geo.ts (builder + facade material) · towers.ts · signs.ts · far.ts · Strip.ts (one strip) · parts
 * (slot.ts, roulette.ts, fountain.ts, show.ts) · config.ts · index.ts (system, commands, places, god items, codex).
 */
import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registerFeature, type FeatureSystem } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerPlace, registerSpawnable, registerTargetProvider, type PlaceDef, type SpawnHandle } from '../../game/registry';
import { registerStructureBuilder, type StructureInstance } from '../structures/Streamer';
import { guaranteedStructureSites } from '../structures/lattice';
import type { StructureSite } from '../structures/types';
import { STRIP } from './config';
import { STRIP_TYPE, deckY, frameOf, stripSitesInRect, toAbs } from './gen';
import { PLACES, ROUND, TOWERS } from './layout';
import { Strip } from './Strip';
import { attachParts } from './parts';
import { LooseBall, LooseSign, type Loose } from './loose';

const NAME = 'strip';

declare module '../../core/events' {
  interface GameEvents {
    /** A neon sign started to fall / hit the deck. */
    'strip.signFall': { strip: string; sign: string };
    'strip.signDown': { strip: string; sign: string };
    /** The One-Armed Giant paid out (coins) or lost (skulls). */
    'strip.jackpot': { strip: string; win: boolean };
    /** The roulette ball left the roundabout / reached the lake. */
    'strip.ball': { strip: string; state: 'free' | 'lake' | 'reset' };
    /** An implosion countdown started / the charges fired. */
    'strip.implode': { strip: string; tower: string; phase: 'countdown' | 'fire' };
  }
}

/** Public API (ctx.features.strip). */
export interface StripApi {
  readonly count: number;
  nearest(): Strip | null;
  implode(kind?: string): string;
  spin(force?: boolean): string;
  release(): string;
  fountain(): string;
  reset(): string;
}

declare module '../../game/features' {
  interface FeatureMap {
    strip: StripApi;
  }
}

const _f = new THREE.Vector3();
const toast = (ctx: GameContext, text: string): void => {
  if (text) ctx.events.emit('toast', { text: text.split('\n')[0] });
};
const COMPASS = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];

export class StripSystem implements FeatureSystem, StripApi {
  readonly name = NAME;
  readonly strips = new Map<string, Strip>();
  private offs: (() => void)[] = [];

  constructor(private ctx: GameContext) {}

  get count(): number {
    return this.strips.size;
  }

  /** F / pad X in a car near the lever or the roundabout (ctx.carInteract chain): true = claimed. */
  private contextPress(): boolean {
    const n = this.nearest();
    if (!n) return false;
    if (n.slot?.inReach) {
      toast(this.ctx, this.spin(false));
      return true;
    }
    if (n.roulette?.inReach) {
      toast(this.ctx, this.release());
      return true;
    }
    return false;
  }

  init(): void {
    const ctx = this.ctx;
    const prev = ctx.carInteract;
    ctx.carInteract = () => this.contextPress() || (prev ? prev() : false);
    this.offs.push(
      ctx.events.on('originShift', (e) => {
        for (const s of this.strips.values()) s.shift(e.delta.x, e.delta.z);
      }),
      ctx.events.on('damage.restored', (e) => {
        for (const s of this.strips.values()) {
          if (e.near) {
            s.toStrip(e.near, _f);
            if (Math.abs(_f.x) > 500 + (e.radius ?? 0) || Math.abs(_f.z) > 1900 + (e.radius ?? 0)) continue;
          }
          for (const p of s.parts) p.reset?.();
        }
      }),
    );
  }

  nearest(): Strip | null {
    let best: Strip | null = null;
    for (const s of this.strips.values()) if (!best || s.dist < best.dist) best = s;
    return best;
  }

  /** Spawned neon signs / roulette balls (outside any strip). */
  readonly loose: Loose[] = [];

  spawnLoose(o: Loose, kind: 'sign' | 'ball'): Loose {
    const same = this.loose.filter((x) => (kind === 'sign' ? x instanceof LooseSign : x instanceof LooseBall));
    if (same.length >= (kind === 'sign' ? 6 : 4)) this.dropLoose(same[0]);
    this.loose.push(o);
    return o;
  }

  dropLoose(o: Loose): void {
    o.dispose();
    const i = this.loose.indexOf(o);
    if (i >= 0) this.loose.splice(i, 1);
  }

  fixedUpdate(dt: number): void {
    for (const s of this.strips.values()) s.fixed(dt);
    for (const o of this.loose) o.fixed(dt);
  }

  update(dt: number): void {
    const ctx = this.ctx;
    const inp = ctx.input;
    if (inp.pressed('strip.spin')) toast(ctx, this.spin(false));
    if (inp.pressed('strip.release')) toast(ctx, this.release());
    const focus = ctx.control?.active?.focus ?? ctx.engine.camera.position;
    _f.copy(focus);
    for (const s of this.strips.values()) {
      s.track(_f);
      s.update(dt);
    }
    for (let i = this.loose.length - 1; i >= 0; i--) {
      const o = this.loose[i];
      if (o.alive) o.update(dt);
      else this.loose.splice(i, 1);
    }
  }

  /** S01 builder: the far LOD now, the near build later (Strip.track). */
  *build(site: StructureSite): Generator<void, StructureInstance | null, void> {
    const s = new Strip(this.ctx, site);
    let ok = false;
    try {
      attachParts(s);
      yield* s.buildFar();
      this.strips.set(site.key, s);
      ok = true;
      const self = this;
      return {
        root: s.root,
        aimY: () => s.root.position.y + 120,
        setHidden: (on: boolean) => s.setHidden(on),
        dispose() {
          self.strips.delete(site.key);
          s.dispose();
        },
      };
    } finally {
      if (!ok) s.dispose();
    }
  }

  /** Strips known around the focus (cachedOnly + the guaranteed one), nearest first. */
  known(r = 60000): { site: StructureSite; dist: number }[] {
    const ctx = this.ctx;
    const f = ctx.control?.active?.focus ?? ctx.engine.camera.position;
    const fx = f.x + ctx.origin.offset.x, fz = f.z + ctx.origin.offset.z;
    let list: StructureSite[] = [];
    try {
      list = stripSitesInRect(fx - r, fz - r, fx + r, fz + r, [], true);
      const seen = new Set(list.map((s) => s.key));
      for (const g of guaranteedStructureSites()) if (g.type === STRIP_TYPE && !seen.has(g.key)) list.push(g);
    } catch {
      return [];
    }
    return list.map((site) => ({ site, dist: Math.sqrt((site.ax - fx) ** 2 + (site.az - fz) ** 2) })).sort((a, b) => a.dist - b.dist);
  }

  /** The nearest strip, its near build finished now if it was still slicing (commands right after a teleport). */
  private ready(): Strip | null {
    const s = this.nearest();
    if (!s) return null;
    if (s.nearState !== 2 && s.dist < 8000) {
      s.startNear();
      try {
        this.ctx.tasks.flush('strip');
      } catch {
        /* best effort */
      }
    }
    return s.nearState === 2 ? s : null;
  }

  // ── API
  implode(kind?: string): string {
    const s = this.ready();
    if (!s) return 'error: no Jackpot Strip built nearby (strip go sign first)';
    if (!s.show) return 'error: the implosion show is not available';
    return s.show.implode(kind);
  }

  spin(force = false): string {
    const s = this.ready();
    if (!s || !s.slot) return 'error: no Jackpot Strip built nearby (strip go giant first)';
    return s.slot.pull(force ? 'win' : null);
  }

  release(): string {
    const s = this.ready();
    if (!s || !s.roulette) return 'error: no Jackpot Strip built nearby (strip go roundabout first)';
    return s.roulette.release();
  }

  fountain(): string {
    const s = this.ready();
    if (!s || !s.fountain) return 'error: no Jackpot Strip built nearby (strip go lake first)';
    return s.fountain.start(40);
  }

  reset(): string {
    let n = 0;
    for (const s of this.strips.values()) {
      s.reset();
      n++;
    }
    return n ? `♻️ ${n} strip${n === 1 ? '' : 's'} rebuilt: towers, signs, the ball, the reels, the coins` : 'error: no Jackpot Strip built';
  }

  dispose(): void {
    for (const o of this.offs) o();
    this.offs.length = 0;
    for (const s of this.strips.values()) s.dispose();
    this.strips.clear();
    for (const o of this.loose) o.dispose();
    this.loose.length = 0;
  }
}

let sys: StripSystem | null = null;
let gctx: GameContext | null = null;

registerFeature({
  name: NAME,
  ids: ['T5-N04'],
  slot: 'postVehicle',
  order: 9,
  create(ctx) {
    gctx = ctx;
    const s = new StripSystem(ctx);
    sys = s;
    ctx.features.strip = s;
    // context actions, live only near the lever / the roundabout: in a car the core interact (F / pad X) is claimed
    // through ctx.carInteract (init); phones get 🎰 SPIN / 🎱 RELEASE context buttons (car, foot, hero)
    const M = ['car', 'foot'] as const;
    const spinReach = (): boolean => !!sys?.nearest()?.slot?.inReach;
    const ballReach = (): boolean => !!sys?.nearest()?.roulette?.inReach;
    ctx.input.registerAction('strip.spin', { label: "Jackpot Strip: pull the One-Armed Giant's lever (in a car: F / pad X near it)", touch: 'context', modes: M, when: spinReach });
    ctx.input.registerAction('strip.release', { label: 'Jackpot Strip: knock the roulette ball off the roundabout (in a car: F / pad X near it)', touch: 'context', modes: M, when: ballReach });
    const B = ['car', 'foot', 'hero'] as const;
    ctx.ui.addButton({ id: 'strip.spin', slot: 'context', label: 'SPIN', icon: '🎰', modes: [...B], priority: 6, visible: spinReach, onPress: () => toast(ctx, s.spin(false)) });
    ctx.ui.addButton({ id: 'strip.release', slot: 'context', label: 'RELEASE', icon: '🎱', modes: [...B], priority: 5, visible: () => ballReach() && !spinReach(), onPress: () => toast(ctx, s.release()) });
    return s;
  },
});

function* none(): Generator<void, StructureInstance | null, void> {
  return null;
}
registerStructureBuilder(STRIP_TYPE, {
  viewDistance: () => STRIP.view * (gctx?.quality.level === 'low' ? 0.65 : 1),
  build: (site: StructureSite) => (sys ? sys.build(site) : none()),
});

// ─────────────────────────────── places / go ───────────────────────────────
const headingTo = (ax: number, az: number, bx: number, bz: number) => ((Math.atan2(bx - ax, -(bz - az)) * 180) / Math.PI + 360) % 360;
type Where = keyof typeof PLACES;
const WHERE: Where[] = ['sign', 'roundabout', 'crown', 'liner', 'lake', 'giant'];

/** Arrival of a strip place (ABSOLUTE x / z, surface y, heading). */
function arrival(site: StructureSite, w: Where): { x: number; z: number; y: number; heading: number; roof: boolean } {
  const f = frameOf(site);
  const P = PLACES[w];
  const a = toAbs(f, P.x, P.z, { x: 0, z: 0 });
  const t = toAbs(f, P.tx, P.tz, { x: 0, z: 0 });
  const up = 'up' in P ? (P as { up: number }).up : 0;
  return { x: a.x, z: a.z, y: deckY(f, P.z) + (up ? up - 1 : 0.15), heading: headingTo(a.x, a.z, t.x, t.z), roof: up > 0 };
}

const LABEL: Record<Where, string> = {
  sign: 'welcome sign', roundabout: 'roundabout', crown: 'Crown roof', liner: 'Liner deck', lake: 'lake', giant: 'One-Armed Giant',
};

function go(ctx: GameContext, w: Where): string {
  const s = sys;
  if (!s) return 'error: the strip feature is not running';
  const tp = ctx.features.teleport;
  if (!tp) return 'error: teleport is off (?no=teleport)';
  const near = s.nearest();
  const k = near ? null : s.known(80000)[0];
  const site = near?.site ?? k?.site;
  if (!site) return 'error: no Jackpot Strip known yet (the lattice is still settling: try again in a few seconds)';
  let A = arrival(site, w);
  let note = '';
  const live = s.strips.get(site.key);
  if (A.roof && (!live || live.nearState !== 2)) {
    // a roof needs the strip's colliders: not built yet (far away) → the street in front of that tower
    const t = TOWERS.find((x) => x.kind === w)!;
    const f = frameOf(site);
    const a = toAbs(f, -Math.sign(t.x) * 10, t.z - 60, { x: 0, z: 0 });
    const b = toAbs(f, t.x, t.z, { x: 0, z: 0 });
    A = { x: a.x, z: a.z, y: deckY(f, t.z - 60) + 0.15, heading: headingTo(a.x, a.z, b.x, b.z), roof: false };
    note = ` · the strip is still far: you arrive in front of ${t.name} (run "strip go ${w}" again once it stands)`;
  }
  const r = tp.go(
    { name: `${site.name} (${LABEL[w]})`, icon: '🎰', ax: A.x, az: A.z, ay: A.y, heading: A.heading },
    {
      alt: 'ground', heading: A.heading, exact: true, y: A.y + 0.3,
      beforeReveal: () => {
        try {
          const l = s.strips.get(site.key);
          if (l) {
            l.startNear();
            ctx.tasks.flush('strip');
          }
        } catch {
          /* best effort */
        }
      },
    },
  );
  return r + note;
}

registerPlace(
  Object.assign(
    (): PlaceDef[] => {
      const s = sys;
      if (!s) return [];
      const k = s.known(40000);
      if (!k.length) return [];
      const site = k[0].site;
      const out: PlaceDef[] = [];
      for (const w of ['sign', 'roundabout', 'crown', 'liner'] as Where[]) {
        const A = arrival(site, w);
        out.push({
          id: `strip-${w}`, name: `Jackpot Strip (${LABEL[w]})`, icon: '🎰', category: 'site', feature: NAME, ax: A.x, az: A.z, ay: A.y,
          blurb: `${site.name} · ${(k[0].dist / 1000).toFixed(1)} km`, arrive: { heading: A.heading },
        });
      }
      return out;
    },
    { feature: NAME },
  ),
);

registerTargetProvider((words) => {
  const s = sys;
  if (!s) return null;
  const q = words.join(' ').trim().toLowerCase().replace(/^the /, '');
  if (!/^(jackpot strip|strip|casino|roulette ball|ball|crown|sail|corkscrew|dice stack|jukebox|comet|liner|one-armed giant|slot machine)$/.test(q)) return null;
  const near = s.nearest();
  const site = near?.site ?? s.known(80000)[0]?.site;
  if (!site) return null;
  const f = frameOf(site);
  const t = TOWERS.find((x) => q.includes(x.kind) || x.name.toLowerCase().includes(q));
  if (t) {
    const a = toAbs(f, t.x, t.z, { x: 0, z: 0 });
    return { x: a.x, z: a.z, name: `${site.name}: ${t.name}` };
  }
  if (q.includes('ball')) {
    const b = near?.roulette?.ballAbs();
    if (b) return { x: b.x, z: b.z, name: 'the roulette ball' };
    const a = toAbs(f, 0, ROUND.z, { x: 0, z: 0 });
    return { x: a.x, z: a.z, name: 'the roulette roundabout' };
  }
  const a = toAbs(f, 0, 0, { x: 0, z: 0 });
  return { x: a.x, z: a.z, name: site.name };
}, NAME);

// ─────────────────────────────── commands ───────────────────────────────
const DOC =
  'strip [list | go sign|roundabout|crown|liner|lake|giant | spin | jackpot | release | implode <crown|sail|corkscrew|dice|jukebox|comet|liner|giant> | fountain | reset [ball] | info] · ' +
  'Jackpot Strip: a 3 km neon boulevard in the red desert (nearest one; a guaranteed strip lies 12–28 km out) · go sign = at the north gate facing the 30 m welcome sign and the whole strip · go roundabout = beside the roulette roundabout (9 m chrome ball on a spinning 70 m turntable) · go crown / liner = on the Crown roof (280 m) / the Liner\'s deck · go lake = the promenade facing the dancing-water lake · go giant = in front of the One-Armed Giant (slot-machine tower) · ' +
  'spin = pull the One-Armed Giant\'s lever (1 in 6 wins: 2,000 coins pour out of its mouth, fireworks, the sky beam turns gold) · jackpot = a spin that wins · release = knock the roulette ball off the roundabout: it rolls down the 1.5 % grade crushing traffic into the lake · ' +
  'implode <tower> = a 10 s countdown on every billboard, roof fireworks, charges floor by floor, the tower drops into its footprint, a 60 m dust wall rolls down the strip · fountain = the 240-jet water show · reset = rebuild everything (reset ball: just the ball)';

registerAgentCommand(
  NAME,
  (args, _raw, ctx) => {
    const s = sys;
    if (!s) return 'error: the strip feature is not running';
    const sub = (args[0] ?? 'list').toLowerCase();
    if (sub === 'go' || sub === 'tp') {
      const w = (args[1] ?? 'sign').toLowerCase().replace('welcome', 'sign').replace('slot', 'giant') as Where;
      if (!WHERE.includes(w)) return `error: strip go ${WHERE.join('|')}`;
      return go(ctx, w);
    }
    if (sub === 'spin' || sub === 'pull') return s.spin(false);
    if (sub === 'jackpot' || sub === 'win') return s.spin(true);
    if (sub === 'release' || sub === 'ball') return s.release();
    if (sub === 'implode' || sub === 'demolish') return s.implode(args[1]);
    if (sub === 'fountain' || sub === 'show') return s.fountain();
    if (sub === 'reset' || sub === 'rebuild') {
      if ((args[1] ?? '').toLowerCase() === 'ball') {
        const n = s.nearest();
        return n?.roulette ? n.roulette.resetBall(true) : 'error: no strip built nearby';
      }
      return s.reset();
    }
    if (sub === 'info') {
      const n = s.nearest();
      if (!n) return 'no strip built';
      return JSON.stringify(stateOf(n));
    }
    const known = s.known(80000);
    if (!known.length) return 'no Jackpot Strip known yet (the lattice is still settling)';
    const f = ctx.control?.active?.focus ?? ctx.engine.camera.position;
    const lines = known.slice(0, 5).map((e) => {
      const fx = f.x + ctx.origin.offset.x, fz = f.z + ctx.origin.offset.z;
      const h = ((Math.atan2(e.site.ax - fx, -(e.site.az - fz)) * 180) / Math.PI + 360) % 360;
      const live = s.strips.get(e.site.key);
      const st = live ? ` · ${live.towers.filter((t) => live.standing(t)).length}/8 towers standing${live.isNear ? ' · near' : ''}` : '';
      return `  · ${e.site.name} · ${(e.dist / 1000).toFixed(1)} km ${COMPASS[Math.round(h / 45) % 8]}${st}`;
    });
    return ['🎰 Jackpot Strips', ...lines, '(strip go sign · strip release · strip jackpot · strip implode crown · strip fountain · strip reset)'].join('\n');
  },
  DOC,
  { feature: NAME, aliases: ['jackpot', 'vegas'] },
);

function stateOf(n: Strip): Record<string, unknown> {
  return {
    name: n.name, dist: Math.round(n.dist), near: n.isNear,
    towersStanding: n.towers.filter((t) => n.standing(t)).length,
    signsStanding: n.signs.filter((x) => x.state === 0).length,
    ball: n.roulette ? n.roulette.state() : null,
    coins: n.slot ? n.slot.live : 0,
    reels: n.slot ? n.slot.phase : null,
    show: n.fountain ? n.fountain.on : false,
    implosion: n.show ? n.show.phase : null,
  };
}

// ─────────────────────────────── god menu, codex, state ───────────────────────────────
const run = (cmd: string): void => {
  const r = gctx?.commands.exec(cmd);
  if (gctx && r) gctx.events.emit('toast', { text: r.split('\n')[0] });
};
registerGodItem({ id: 'strip.implode', tab: 'world', section: 'Destruction', label: 'Implode a strip tower', icon: '🏙️', feature: NAME, kind: 'button', hold: 0.5, onPress: () => run('strip implode'), command: 'strip implode' });
registerGodItem({ id: 'strip.release', tab: 'world', section: 'Destruction', label: 'Release the roulette ball', icon: '🎱', feature: NAME, kind: 'button', onPress: () => run('strip release'), command: 'strip release' });
registerGodItem({ id: 'strip.fountain', tab: 'world', section: 'Destruction', label: 'Fountain show', icon: '⛲', feature: NAME, kind: 'button', onPress: () => run('strip fountain'), command: 'strip fountain' });
registerGodItem({ id: 'strip.jackpot', tab: 'world', section: 'Places', label: 'Jackpot!', icon: '🎰', feature: NAME, kind: 'button', onPress: () => run('strip jackpot'), command: 'strip jackpot' });
registerGodItem({ id: 'strip.go', tab: 'world', section: 'Places', label: 'Jackpot Strip', icon: '🌃', feature: NAME, kind: 'button', onPress: () => run('strip go sign'), command: 'strip go sign' });
registerGodItem({ id: 'strip.reset', tab: 'world', section: 'Places', label: 'Rebuild the strip', icon: '♻️', feature: NAME, kind: 'button', onPress: () => run('strip reset'), command: 'strip reset' });

const handle = (o: Loose): SpawnHandle => ({
  get alive() {
    return o.alive;
  },
  get position() {
    return o.position;
  },
  despawn: () => sys?.dropLoose(o),
});
registerSpawnable({
  id: 'strip.sign', name: 'Neon sign', icon: '🍸', group: 'Props', feature: NAME, footprint: 14, cost: { bodies: 0, draws: 2 },
  spawn: (at, ctx) => (sys ? handle(sys.spawnLoose(new LooseSign(ctx, at.position, at.yaw), 'sign')) : null),
});
registerSpawnable({
  id: 'strip.ball', name: 'Roulette ball', icon: '🎱', group: 'Props', feature: NAME, footprint: 10, cost: { bodies: 1, draws: 1 },
  spawn: (at, ctx) => (sys ? handle(sys.spawnLoose(new LooseBall(ctx, at.position.clone().add(new THREE.Vector3(0, 30, 0)), at.velocity), 'ball')) : null),
});

registerCodex({
  id: 'T5-N04', title: 'Jackpot Strip', category: 'Places', feature: NAME,
  pitch: 'A neon boulevard in the middle of the desert: casino towers, a slot-machine skyscraper and a 9 m roulette ball waiting to roll.',
  controls: {
    pc: 'Drive: ram the One-Armed Giant\'s lever (or 🎰 SPIN), hit the roundabout rim (or 🎱 RELEASE), clip a sign pylon to drop it across the lanes · God ▸ World ▸ Destruction ▸ Implode a strip tower',
    pad: 'Same; in a car near the lever / the roundabout X spins or releases · God menu ▸ Destruction',
    phone: 'Tap 🎰 SPIN near the lever, 🎱 RELEASE near the roundabout · God ▸ Destruction ▸ Implode a strip tower',
  },
  actions: ['strip.spin', 'strip.release'],
  tryIt: 'strip go roundabout; wait 2; strip release',
});

registerAgentState(NAME, () => {
  const s = sys;
  if (!s) return null;
  const n = s.nearest();
  return { strips: s.strips.size, near: n ? stateOf(n) : null };
});
