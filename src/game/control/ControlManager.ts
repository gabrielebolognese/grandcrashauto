import { CONFIG } from '../../config';
import { reportError } from '../../core/debugOverlay';
import { leakWatch } from '../../core/leakWatch';
import { withCompileBeforeShow } from '../../core/warm';
import type { GameContext, IControl, PlayerMode } from '../contracts';
import { registerPlayable, registry, type Handoff, type Playable, type PlayableDef } from '../registry';
import { blankHandoff, carPlayable } from './carPlayable';
import { footPlayable } from './footPlayable';
import { PLANE_CRUISE, PLANE_MIN_AGL, PLANE_TYPES, planePlayable } from './planePlayable';

const tmpH = blankHandoff();
/** Z09: a placement farther than this (m) from the controllable streams its arrival (ctx.streaming.prepare). */
const FAR_PLACE = 600;
const tmpPlace = blankHandoff();

/**
 * Z00 · ctx.control: who the player controls. The car and the planes are core adapters (carPlayable, planePlayable);
 * every other controllable (hero, trucks, jets, ships…) is a registered Playable (registry.registerPlayable). Become
 * swaps the controllable at the same position, velocity and altitude: the previous one exits (parks / despawns),
 * the next one enters with the hand-off, Game switches the player mode. Owner: T1.
 */
export class ControlManager implements IControl {
  private readonly car: Playable;
  private readonly foot: Playable;
  private readonly planes = new Map<string, Playable>();
  /** The registered playable in control while the mode is neither car nor plane. */
  private current: Playable | null = null;
  /** Z08 (?debug / ?leak): the last instance each id handed out (weak: a replaced one must be collectable). */
  private seen: Map<string, WeakRef<Playable>> | null = leakWatch.enabled ? new Map() : null;

  constructor(private ctx: GameContext) {
    this.car = carPlayable(ctx);
    this.foot = footPlayable(ctx);
    for (const p of PLANE_TYPES) this.planes.set(p.type, planePlayable(ctx, p.type));
  }

  /** Core playables (Become menu): the car and every plane type. Called once by Game. */
  registerCore(): void {
    registerPlayable({ id: 'car', name: 'Your car', icon: '🚗', group: 'Cars', mode: 'car', feature: 'core', get: () => this.car });
    registerPlayable({ id: 'foot', name: 'On foot', icon: '🚶', group: 'Characters', mode: 'foot', feature: 'core', get: () => this.foot });
    for (const p of PLANE_TYPES) {
      registerPlayable({
        id: `plane.${p.type}`, name: p.name, icon: p.icon, group: 'Planes', mode: 'plane', feature: 'core', air: true,
        minAgl: PLANE_MIN_AGL, cruise: PLANE_CRUISE[p.type], get: () => this.planes.get(p.type)!,
      });
    }
  }

  get active(): Playable {
    const { ctx } = this;
    const m = ctx.game.mode;
    if (m === 'car') return ctx.vehicle.playable ?? this.car; // T6 hook (V01): a generated fleet car is its own playable
    if (m === 'plane') {
      // T7 hook (P01): jets (and any later plane type) get their adapter on first use, never the car's
      const t = ctx.planes.currentType ?? 'jumbo';
      let p = this.planes.get(t);
      if (!p) this.planes.set(t, (p = planePlayable(ctx, t)));
      return p;
    }
    return this.current ?? this.car;
  }

  handoff(out?: Handoff): Handoff {
    return this.active.handoff(out ?? blankHandoff());
  }

  place(h: Handoff): void {
    // Z09: a far placement (a command's `teleport at`, a bookmark) streams its arrival first: re-centred origin,
    // colliders + coarse tiles first. G02 prepared already (busy) → nothing here.
    const s = this.ctx.streaming;
    if (s && !s.busy && this.ctx.game.state === 'driving') {
      const cur = this.active.handoff(tmpPlace).position; // not tmpH: becomeNow passes tmpH in here
      const dx = h.position.x - cur.x;
      const dz = h.position.z - cur.z;
      if (dx * dx + dz * dz > FAR_PLACE * FAR_PLACE) {
        const off = this.ctx.origin.offset;
        const ax = h.position.x + off.x;
        const az = h.position.z + off.z;
        try {
          s.prepare(ax, az, { air: !h.grounded && h.agl >= CONFIG.streaming.airAgl }).catch(() => undefined);
        } catch (err) {
          reportError('[control] streaming.prepare failed', err);
        }
        // the origin may have moved under us: the hand-off is LOCAL
        h.position.x = ax - this.ctx.origin.offset.x;
        h.position.z = az - this.ctx.origin.offset.z;
      }
    }
    this.active.place(h);
  }

  become(id: string, opts?: { keepBehind?: boolean; agl?: number; speed?: number }): Promise<string> {
    const def = findPlayable(id);
    const need = def ? this.ctx.lazy?.playableNeeds(def) : null;
    return def && need ? this.becomeLoaded(def, need, opts) : Promise.resolve(this.becomeNow(id, opts));
  }

  /** Bumps with every Become: one that waited for its chunk gives way to a newer one. */
  private seq = 0;

  /** Z12: its code is still on the way: fetch it, then become (unless you became something else meanwhile). */
  private async becomeLoaded(def: PlayableDef, need: string, opts?: { keepBehind?: boolean; agl?: number; speed?: number }): Promise<string> {
    const lazy = this.ctx.lazy!;
    const seq = ++this.seq;
    let rep = `error: ${def.name} could not load`;
    lazy.announce(def);
    await lazy.load(need, async () => {
      if (seq !== this.seq) rep = `${def.name}: you became something else meanwhile`;
      else rep = await this.become(def.id, opts); // it may need a second chunk ("Hero: my character")
    });
    return rep;
  }

  /** Same as become(), synchronous (the command language reports at once). */
  becomeNow(id: string, opts?: { keepBehind?: boolean; agl?: number; speed?: number }): string {
    const { ctx } = this;
    const def = findPlayable(id);
    const need = def ? ctx.lazy?.playableNeeds(def) : null;
    if (def && need) {
      void this.becomeLoaded(def, need, opts).then((r) => r.startsWith('error') && ctx.events.emit('toast', { text: r, ms: 2400 }));
      return `becoming ${def.name}: loading, one moment`;
    }
    if (!def) return `error: nothing called "${id}" to become. Try: ${registry.playables().map((p) => p.id).join(', ')}`;
    if (ctx.game.state !== 'driving') ctx.game.play();
    if (ctx.game.state !== 'driving') return 'error: cannot take control now';
    this.seq++;
    let next: Playable;
    try {
      next = def.get(ctx);
    } catch (err) {
      reportError(`[control] ${def.id}.get() threw`, err);
      return `error: ${def.name} is not available (${(err as Error)?.message ?? err})`;
    }
    if (this.seen) this.watchPlayable(def.id, next);
    const prev = this.active;
    const h = prev.handoff(tmpH);
    // arrive in the air when it flies (keep altitude + speed), at the asked height / speed
    if (opts?.agl !== undefined && Number.isFinite(opts.agl)) {
      h.position.y += opts.agl - h.agl;
      h.agl = opts.agl;
      h.grounded = opts.agl <= 0.5;
    }
    if (def.air && def.minAgl && h.agl < def.minAgl) {
      h.position.y += def.minAgl - h.agl;
      h.agl = def.minAgl;
      h.grounded = false;
    }
    const want = opts?.speed ?? (def.air && def.cruise && h.velocity.length() < def.cruise * 0.6 ? def.cruise : undefined);
    if (want !== undefined && Number.isFinite(want)) h.velocity.set(Math.sin(h.yaw) * want, h.velocity.y, Math.cos(h.yaw) * want);
    if (next === prev) {
      next.place(h);
      return `already ${def.name}: moved`;
    }
    try {
      // plane → plane swaps in the air (switchType), keeping position and heading
      const planeSwap = prev.mode === 'plane' && def.mode === 'plane';
      if (!planeSwap && (!opts?.keepBehind || prev.mode === 'plane')) prev.exit();
    } catch (err) {
      reportError(`[control] ${prev.id}.exit() threw`, err);
    }
    this.current = def.mode === 'car' || def.mode === 'plane' ? null : next;
    // the new mode first: listeners (input, UI, the walker, the agent) switch before the new controllable starts.
    // Planes set it themselves when their flight starts.
    if (def.mode !== 'plane' && ctx.game.mode !== def.mode) ctx.game.setMode(def.mode);
    try {
      withCompileBeforeShow(ctx, () => next.enter(h)); // Z02: a never-drawn model compiles before it shows
    } catch (err) {
      reportError(`[control] ${def.id}.enter() threw`, err);
      this.current = null;
      if (ctx.game.mode !== 'car') ctx.game.setMode('car');
      return `error: ${def.name} failed to start (${(err as Error)?.message ?? err})`;
    }
    if (ctx.game.mode !== def.mode) ctx.game.setMode(def.mode);
    ctx.events.emit('controlChanged', { id: def.id, mode: def.mode });
    ctx.events.emit('toast', { text: `${def.icon} ${def.name}`, ms: 1300 });
    return `you are now ${def.name}${h.grounded ? '' : `, ${Math.round(h.agl)} m up`}`;
  }

  /**
   * Z08: most playables are singletons (exit() parks them: they stay reachable by design, not a leak). A def whose
   * get() hands out a NEW instance makes the previous one garbage: leakWatch names it if something still holds it.
   */
  private watchPlayable(id: string, p: Playable): void {
    const seen = this.seen!;
    const old = seen.get(id)?.deref();
    if (old === p) return;
    if (old) leakWatch.released(old, `playable:${id}`);
    leakWatch.track(p, `playable:${id}`);
    seen.set(id, new WeakRef(p));
  }

  /** The registered playable of a mode left without its owner (mode switched by someone else): back to the car. */
  modeChanged(mode: PlayerMode): void {
    if (mode === 'car' || mode === 'plane') this.current = null;
  }
}

/** Exact id, then a unique prefix / name match ("jumbo" → plane.jumbo, "hero" → hero.ki). */
export function findPlayable(q: string): PlayableDef | undefined {
  const all = registry.playables();
  const s = q.toLowerCase().trim();
  const exact = all.find((p) => p.id === s);
  if (exact) return exact;
  const m = all.filter((p) => p.id.endsWith('.' + s) || p.id.startsWith(s + '.') || p.name.toLowerCase() === s);
  if (m.length >= 1) return m[0];
  const loose = all.filter((p) => p.id.includes(s) || p.name.toLowerCase().includes(s));
  return loose.length ? loose[0] : undefined;
}
