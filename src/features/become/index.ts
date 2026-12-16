/**
 * G03 · Become anything (T2), runtime side. Slice 1 = LEAVE-BEHIND: the plane you leave in the air (Become anything
 * else, or board another sky plane) stays in the sky with nobody at the controls (the plane system hands over the
 * REAL airframe with its damage: 'planes.leftBehind') and spirals down into whatever is below, rolling into a torn
 * side; the director offers WATCH IT (O / pad DIRECTOR / the bottom-centre button) and follows it down to the impact.
 * The Become menu itself is the god menu's Become tab (src/features/god/tabs/become.ts); the quick list (Y), the rules
 * module and the playable adapters land with the rest of G03 (then `ids: ['G03']`). See docs/part4/G03.md.
 */
import type * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registerFeature, type FeatureSystem } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex } from '../../game/registry';
import type { PlaneTypeId } from '../../plane/types';
import { BECOME } from './config';
import { LeaveBehind } from './LeaveBehind';

const NAME = 'become';

/** ctx.features.become */
export interface BecomeApi {
  /** Ghost planes (planes you left) still in the sky. */
  readonly ghosts: number;
  /** WATCH IT: the director follows your newest (or this) ghost plane down. Report text. */
  watch(id?: number): string;
  /** The same on the next frame (from a menu that is closing: input is still blocked this frame). */
  watchSoon(id?: number): string;
  /** Send it down now. Report text. */
  drop(id?: number): string;
  /** Leave planes behind (session switch). */
  leaveBehind: boolean;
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
  }
}

class BecomeFeature implements FeatureSystem, BecomeApi {
  readonly name = NAME;
  readonly lb: LeaveBehind;
  private pending: { id?: number } | null = null;

  constructor(private readonly ctx: GameContext) {
    this.lb = new LeaveBehind(ctx);
  }

  init(): void {
    this.lb.init();
  }

  update(dt: number): void {
    this.lb.update(dt);
    const w = this.pending;
    if (w) {
      this.pending = null;
      const r = this.lb.watch(w.id);
      if (r.startsWith('error')) this.ctx.events.emit('toast', { text: `👁 ${r.slice(7)}`, ms: 2000 });
    }
  }

  dispose(): void {
    this.lb.dispose();
  }

  get ghosts(): number {
    return this.lb.ghosts.length;
  }

  get leaveBehind(): boolean {
    return this.lb.enabled && BECOME.leaveBehind;
  }

  set leaveBehind(v: boolean) {
    this.lb.enabled = v;
    if (v) BECOME.leaveBehind = true;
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
registerFeature({ name: NAME, ids: [], slot: 'postVehicle', create: (ctx) => (sys = new BecomeFeature(ctx)) });

function ghostList(): string {
  const lb = sys?.lb;
  if (!lb) return 'error: become feature off (?no=become)';
  const rows = lb.rows();
  const head = `leave-behind ${lb.enabled && BECOME.leaveBehind ? 'on' : 'off'} · ${lb.made} left this session`;
  if (!rows.length) return `${head} · no plane of yours in the sky (fly, then "become hero": your plane flies on empty)`;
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
    if (a0 === 'drop' || a0 === 'down' || a0 === 'crash') return lb.drop(id);
    if (a0 === 'on' || a0 === 'off') {
      sys!.leaveBehind = a0 === 'on';
      return a0 === 'on'
        ? 'leave-behind on: a plane you leave in the air flies on with nobody at the controls and spirals down'
        : 'leave-behind off: a plane you leave goes back to its stand';
    }
    return 'error: ghost [list] · ghost watch [#id] · ghost drop [#id] · ghost on|off';
  },
  'ghost [list | watch [#id] | drop [#id] | on | off] — G03 leave-behind: a plane you leave in the air (become anything else, or board another sky plane) flies on with nobody at the controls, noses over into a spiral dive and crashes on its own. watch = the director follows it down to the impact (also the WATCH IT button / O); drop = it falls now',
  { feature: NAME, aliases: ['leavebehind'] },
);

registerAgentState(NAME, () => {
  const lb = sys?.lb;
  if (!lb) return null;
  return { leaveBehind: lb.enabled && BECOME.leaveBehind, made: lb.made, ghosts: lb.rows() };
});

registerCodex({
  id: 'G03',
  title: 'Become anything',
  pitch: 'Car, jumbo, jet, hero: swap mid-action. The plane you leave flies on, empty, and crashes on its own.',
  category: 'God mode',
  feature: NAME,
  controls: {
    pc: 'Tab → Become: pick anything, same place, speed and height · leave a plane in the air (become a car, go on foot = skydive, a jet, or board another plane on the map) and it flies on empty, noses over and spirals into the ground · O (or click 👁 WATCH IT) = follow it down to the crash',
    pad: 'GOD (View) → Become · DIRECTOR (View + D-pad →) while 👁 WATCH IT shows = follow your old plane down',
    phone: '☰ → Become · tap 👁 WATCH IT (bottom centre) after leaving a plane = follow it down to the crash',
  },
  actions: ['director.toggle'],
  tryIt: 'become plane.jumbo agl 2500; wait 3; become foot; wait 1; ghost watch',
});
