/**
 * G03 · Become anything (T2). Swap into any car, truck, plane, jet, the walker (later: helicopters, ships, the hero)
 * right where you are, at your speed, heading and height (docs/part4/G03.md):
 *  - Swap.ts: the one swap path (command, god menu Become tab, quick list): rules.ts (lift into the air at cruise,
 *    fall with momentum, hover, altitude chips) → leave-behind → Z00 ControlManager → swap moment (SwapFx.ts flash,
 *    shimmer shell, whoomp; CameraRig.swapEase: FOV punch + 0.6 s ease from the old view) → recents.
 *  - Leave-behind: the plane you leave in the air flies on with nobody at the controls (the plane system hands over the
 *    REAL airframe: 'planes.leftBehind' → LeaveBehind.ts spirals it down; 👁 WATCH IT = the director follows it); a car
 *    you leave at speed for another car rolls on as its fleet twin (cars.ts); a car you leave mid-air gets WATCH IT too.
 *  - cars.ts: car.coupe / car.muscle / car.hatch / car.suv (garage models, stock parts, your paint).
 *  - QuickList.ts: Y / pad View + Y / phone long-press ☰ → 8 tiles (★ combos, god-menu favourites, recents) + height
 *    chips, bullet time while open.
 */
import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registerFeature, type FeatureSystem } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registry, type PlayableGroup } from '../../game/registry';
import type { PlaneTypeId } from '../../plane/types';
import { registerGarageCars } from './cars';
import { BECOME } from './config';
import { LeaveBehind } from './LeaveBehind';
import { QuickList } from './QuickList';
import { minAglOf } from './rules';
import { resolvePlayable, Swapper, type BecomeOpts } from './Swap';

const NAME = 'become';
export const QUICK_ACTION = 'become.quick';

/** ctx.features.become */
export interface BecomeApi {
  /** Become a playable (id, alias or name) with the G03 rules, leave-behind and swap moment. Report text. */
  become(q: string, opts?: BecomeOpts): string;
  /** What you are now (car.<model> included). */
  readonly current: string;
  /** Open / close / toggle (undefined) the quick list; phone = the right-half fan. Report text. */
  quick(open?: boolean, phone?: boolean): string;
  readonly quickOpen: boolean;
  /** Ghost planes (planes you left) still in the sky. */
  readonly ghosts: number;
  /** WATCH IT: the director follows your newest (or this) ghost plane down. Report text. */
  watch(id?: number): string;
  /** The same on the next frame (from a menu that is closing: input is still blocked this frame). */
  watchSoon(id?: number): string;
  /** Send it down now. Report text. */
  drop(id?: number): string;
  /** Leave planes / cars behind (session switch). */
  leaveBehind: boolean;
  /** U02 (map "Become … here"): the recent picks, newest first (playable id + altitude chip, null = here). */
  readonly recent?: readonly { id: string; agl: number | null }[];
}

declare module '../../game/features' {
  interface FeatureMap {
    become: BecomeApi;
  }
}

declare module '../../core/events' {
  interface GameEvents {
    /** G03: the plane you left flies on, empty (sky plane `id`, LOCAL position). */
    'become.leftBehind': { id: number; type: PlaneTypeId; position: THREE.Vector3 };
    /** G03: you became something else (playable ids, the rule that applied, the height you arrived at). */
    'become.swapped': { from: string; to: string; rule: string; agl: number };
    /** G03: the quick list opened / closed. */
    'become.quick': { open: boolean };
  }
}

class BecomeFeature implements FeatureSystem, BecomeApi {
  readonly name = NAME;
  readonly lb: LeaveBehind;
  readonly swap: Swapper;
  readonly quickList: QuickList;
  private pending: { id?: number } | null = null;
  private offs: (() => void)[] = [];

  constructor(private readonly ctx: GameContext) {
    this.lb = new LeaveBehind(ctx);
    this.swap = new Swapper(ctx);
    this.quickList = new QuickList(ctx, this.swap);
    ctx.input.registerAction(QUICK_ACTION, { label: 'Become quick list (phone: long-press ☰)', keys: ['KeyY'], pad: ['BECOME'], modes: 'all', ui: true });
    registerGarageCars(ctx, (m) => this.swap.onCarModel(m));
  }

  init(): void {
    const { ctx } = this;
    this.lb.init();
    this.swap.init();
    this.quickList.init();
    this.offs.push(
      ctx.events.on('originShift', ({ delta }) => this.swap.originShift(delta.x, delta.z)),
      ctx.events.on('stateChanged', ({ to }) => {
        if (to === 'garage') this.swap.garageReset();
        if (to !== 'driving' && to !== 'paused') this.swap.clear();
      }),
    );
  }

  update(dt: number): void {
    this.lb.update(dt);
    this.swap.update(dt, Math.min(0.1, Math.max(0, this.ctx.engine.realDt)));
    const w = this.pending;
    if (w) {
      this.pending = null;
      const r = this.lb.watch(w.id);
      if (r.startsWith('error')) this.ctx.events.emit('toast', { text: `👁 ${r.slice(7)}`, ms: 2000 });
    }
  }

  uiUpdate(realDt: number): void {
    const { ctx } = this;
    if (ctx.input.pressed(QUICK_ACTION)) {
      if (this.quickList.isOpen) this.quickList.toggle();
      else if (ctx.game.state === 'driving' && ctx.input.enabled && !ctx.features.god?.isOpen && !ctx.nav?.mapOpen) this.quickList.open();
    }
    this.quickList.uiUpdate(realDt);
    // the swap shell keeps blooming while the world is paused / frozen
    if (ctx.game.state !== 'driving') this.swap.fx.update(realDt);
  }

  dispose(): void {
    for (const off of this.offs) off();
    this.offs.length = 0;
    this.quickList.dispose();
    this.swap.dispose();
    this.lb.dispose();
  }

  // ─────────────────────────────── BecomeApi ───────────────────────────────
  become(q: string, opts?: BecomeOpts): string {
    return this.swap.become(q, opts);
  }

  get current(): string {
    return this.swap.currentId();
  }

  get recent(): readonly { id: string; agl: number | null }[] {
    return this.swap.store.data.recent;
  }

  quick(open?: boolean, phone?: boolean): string {
    if (open === undefined) return this.quickList.toggle(phone);
    if (open) return this.quickList.open(phone);
    this.quickList.close();
    return 'quick list closed';
  }

  get quickOpen(): boolean {
    return this.quickList.isOpen;
  }

  get ghosts(): number {
    return this.lb.ghosts.length;
  }

  get leaveBehind(): boolean {
    return this.lb.enabled && BECOME.leaveBehind;
  }

  set leaveBehind(v: boolean) {
    this.lb.enabled = v;
    BECOME.leaveBehind = v;
  }

  watch(id?: number): string {
    return this.lb.watch(id);
  }

  watchSoon(id?: number): string {
    if (!this.lb.find(id)) return 'error: no plane of yours in the sky (fly, then become anything else: it flies on empty)';
    this.pending = { id };
    return 'director: following your plane down';
  }

  drop(id?: number): string {
    return this.lb.drop(id);
  }
}

let sys: BecomeFeature | null = null;
registerFeature({
  name: NAME,
  ids: ['G03'],
  slot: 'postVehicle',
  create: (ctx) => {
    sys = new BecomeFeature(ctx);
    // core's minimal `become` is installed before features exist: the override must register here
    registerAgentCommand('become', (args) => becomeCommand(args), BECOME_DOC, { feature: NAME, override: true });
    return sys;
  },
});

// ─────────────────────────────── commands ───────────────────────────────
const BECOME_DOC =
  'become <id|name> [agl M | 500m | 3km] [speed V [kmh]] [keep|drop] — G03: be anything registered right here, same heading and speed: into a plane / jet you are lifted to ≥ 300 m / 200 m (helicopters 30 m) at cruise, level; into a car or on foot from the air you keep your height and velocity (a car falls, on foot = skydive); agl = an altitude chip (drop from there); keep = the old one always flies / rolls on empty, drop = it never does (it parks). Aliases: jumbo, viper, jet.viper, taxi, coupe, hero… · become (list) · become back (what you were just before, right here) · become quick [open|close] (the Y quick list) · become pin <id> [agl M] (★ a quick-list combo) · become recent';

const num = (s: string | undefined) => (s === undefined ? NaN : parseFloat(s));
const fmtAgl = (a: number | null) => (a === null ? 'here' : a >= 1000 ? `${+(a / 1000).toFixed(1)} km` : `${Math.round(a)} m`);

function parseBecome(args: string[]): { q: string; agl: number | null; speed?: number; keep: boolean; drop: boolean } {
  const words: string[] = [];
  let agl: number | null = null;
  let speed: number | undefined;
  let keep = false;
  let drop = false;
  for (let i = 0; i < args.length; i++) {
    const w = args[i];
    if ((w === 'agl' || w === 'alt' || w === 'altitude' || w === 'height') && Number.isFinite(num(args[i + 1]))) {
      agl = num(args[++i]);
      const u = args[i + 1];
      if (u === 'km') {
        agl *= 1000;
        i++;
      } else if (u === 'm') i++;
      continue;
    }
    if (w === 'speed' && Number.isFinite(num(args[i + 1]))) {
      let v = num(args[++i]);
      const u = args[i + 1];
      if (u === 'kmh' || u === 'km/h') {
        v /= 3.6;
        i++;
      } else if (u === 'mph') {
        v /= 2.237;
        i++;
      } else if (u === 'ms' || u === 'm/s') i++;
      speed = v;
      continue;
    }
    if (w === 'keep') keep = true;
    else if (w === 'drop') drop = true;
    else if (w === 'here') agl = null;
    else {
      const m = /^(\d+(?:\.\d+)?)(m|km)$/.exec(w);
      if (m) agl = parseFloat(m[1]) * (m[2] === 'km' ? 1000 : 1);
      else words.push(w);
    }
  }
  return { q: words.join(' '), agl, speed, keep, drop };
}

function becomeCommand(args: string[]): string {
  const s = sys;
  if (!s) return 'error: become feature off (?no=become)';
  const a0 = args[0] ?? '';
  if (!a0 || a0 === 'list') return playablesText('', s.current);
  if (a0 === 'quick' || a0 === 'menu') {
    const w = args[1];
    if (w === 'close' || w === 'off') return s.quick(false);
    if (w === 'list' || w === 'show') return `quick list tiles: ${s.quickList.preview().join(' · ')}`;
    return s.quick(true, w === 'phone');
  }
  if (a0 === 'back' || a0 === 'previous' || a0 === 'last') {
    // what you were just before, right here (not at its old height)
    const cur = s.current;
    const prev = s.swap.store.data.recent.find((p) => p.id !== cur);
    if (!prev) return 'error: nothing to go back to yet';
    return s.become(prev.id, { agl: null });
  }
  if (a0 === 'recent' || a0 === 'recents') {
    const r = s.swap.store.data.recent;
    return r.length ? `recent: ${r.map((p) => `${p.id} @ ${fmtAgl(p.agl)}`).join(' · ')}` : 'no swaps yet';
  }
  if (a0 === 'pin' || a0 === 'unpin' || a0 === 'fav') {
    const p = parseBecome(args.slice(1));
    const d = resolvePlayable(p.q);
    if (!d) return `error: nothing called "${p.q}"`;
    const was = s.swap.isPinned(d.id, p.agl);
    if ((a0 === 'unpin') !== was) return `${d.id} @ ${fmtAgl(p.agl)} is ${was ? 'already pinned' : 'not pinned'}`;
    const on = s.swap.togglePin(d.id, p.agl);
    return `${on ? '★ pinned' : '☆ unpinned'} ${d.name} @ ${fmtAgl(p.agl)} (quick list: Y)`;
  }
  const p = parseBecome(args);
  if (!p.q) return 'error: become <id|name> [agl M] [speed V] [keep|drop] ("become" lists everything)';
  return s.become(p.q, { agl: p.agl, speed: p.speed, keep: p.keep, drop: p.drop });
}

const GROUPS: PlayableGroup[] = ['Cars', 'Trucks', 'Machines', 'Planes', 'Jets', 'Helicopters', 'Ships', 'Characters', 'Other'];

function playablesText(group: string, current: string): string {
  const all = registry.playables();
  const g = group.toLowerCase();
  const lines: string[] = [];
  for (const G of GROUPS) {
    if (g && !G.toLowerCase().startsWith(g)) continue;
    const list = all.filter((p) => p.group === G);
    if (!list.length) continue;
    lines.push(
      `${G}: ${list
        .map((p) => `${p.id}${p.id === current ? ' (YOU)' : ''}${p.air ? ` [flies ≥${Math.round(minAglOf(p))} m${p.cruise ? ` ${Math.round(p.cruise * 3.6)} km/h` : ''}]` : ''}`)
        .join(' · ')}`,
    );
  }
  if (!lines.length) return group ? `error: no group "${group}" (${GROUPS.join(', ')})` : 'nothing registered';
  return `you are ${current} · become <id> [agl M] [keep|drop]\n${lines.join('\n')}`;
}

registerAgentCommand('playables', (args) => playablesText(args[0] ?? '', sys?.current ?? ''), 'playables [group] — everything you can become, by group (cars, trucks, planes, jets, characters…), with the ones that fly and their start height / cruise; YOU marks what you are', { feature: NAME });

function ghostList(): string {
  const lb = sys?.lb;
  if (!lb) return 'error: become feature off (?no=become)';
  const rows = lb.rows();
  const head = `leave-behind ${lb.enabled && BECOME.leaveBehind ? 'on' : 'off'} · ${lb.made} left this session`;
  if (!rows.length) return `${head} · no plane of yours in the sky (fly, then "become foot": your plane flies on empty)`;
  return `${head}\n${rows
    .map((r) => `#${r.id} ${r.type} · ${r.down ? 'CRASHED' : `${r.alt} m · ${r.speedKmh} km/h · ${r.falling ? 'falling' : `dive ${r.dive}° · bank ${r.bank}°`}${r.hurt > 0 ? ` · hurt ${Math.round(r.hurt * 100)} %` : ''}${r.impactIn > 0 ? ` · impact in ${r.impactIn} s` : ''}`}`)
    .join('\n')}`;
}

registerAgentCommand(
  'ghost',
  (args) => {
    const lb = sys?.lb;
    if (!lb) return 'error: become feature off (?no=become)';
    const a0 = args[0] ?? '';
    const id = args[1] !== undefined ? parseInt(args[1].replace('#', ''), 10) : undefined;
    if (!a0 || a0 === 'list' || a0 === 'status') return ghostList();
    if (a0 === 'watch' || a0 === 'follow' || a0 === 'film') return lb.watch(id);
    if (a0 === 'car') return sys!.swap.watchCar();
    if (a0 === 'drop' || a0 === 'down' || a0 === 'crash') return lb.drop(id);
    if (a0 === 'on' || a0 === 'off') {
      sys!.leaveBehind = a0 === 'on';
      return a0 === 'on'
        ? 'leave-behind on: a plane you leave in the air flies on with nobody at the controls and spirals down; a car you leave at speed for another car rolls on'
        : 'leave-behind off: a plane you leave goes back to its stand, a car you leave is reused';
    }
    return 'error: ghost [list] · ghost watch [#id] · ghost car · ghost drop [#id] · ghost on|off';
  },
  'ghost [list | watch [#id] | car | drop [#id] | on | off] — G03 leave-behind: a plane you leave in the air (become anything else, or board another sky plane) flies on with nobody at the controls, noses over into a spiral dive and crashes on its own. watch = the director follows it down to the impact (also the WATCH IT button / O); car = follow the car you left mid-air to its landing; drop = the plane falls now',
  { feature: NAME, aliases: ['leavebehind'] },
);

registerAgentState(NAME, () => {
  const s = sys;
  if (!s) return null;
  const lb = s.lb;
  return {
    current: s.current,
    swaps: s.swap.swaps,
    lastRule: s.swap.lastRule,
    lastFrom: s.swap.lastFrom,
    quickOpen: s.quickList.isOpen,
    twins: s.swap.twins.length,
    wrecks: s.swap.wrecks,
    leaveBehind: lb.enabled && BECOME.leaveBehind,
    made: lb.made,
    ghosts: lb.rows(),
  };
});

registerCodex({
  id: 'G03',
  title: 'Become anything',
  pitch: 'Car, jumbo, jet, hero: swap mid-action, same speed, same sky. What you leave flies on, empty, and crashes on its own; a car you blew up stays a burning wreck while you drive off in a fresh one.',
  category: 'God mode',
  feature: NAME,
  controls: {
    pc: 'Y = quick list (8 favourites / recents · 1–8 or click · Q/E height Here · 500 m · 3 km · 10 km · F ★ pins a combo · Y/Esc close) · Tab → Become = everything · into a plane you are lifted into the sky at cruise; into a car from the air you fall · leave a plane in the air and it spirals down on its own: O (or 👁 WATCH IT) follows it',
    pad: 'View + Y = quick list (D-pad moves, A becomes, LB/RB height, X ★, B closes) · GOD (View) → Become = everything · DIRECTOR (View + D-pad →) while 👁 WATCH IT shows = follow what you left',
    phone: 'long-press ☰ = quick list (8 big tiles on the right: tap one, long-press = ★, height chips on top) · ☰ → Become = everything · tap 👁 WATCH IT to follow what you left down',
  },
  actions: [QUICK_ACTION, 'director.toggle'],
  tryIt: 'become car.coupe; gas 3; wait 2.5; become plane.jumbo agl 3000; wait 3; become foot; wait 1; ghost watch',
  caption: { pc: 'Press Y for the Become quick list', pad: 'View + Y = the Become quick list', phone: 'Long-press ☰ for the Become quick list' },
  icon: '🎭',
});
