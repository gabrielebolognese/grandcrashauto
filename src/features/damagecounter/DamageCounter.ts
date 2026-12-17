import type * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import type { FeatureSave } from '../../core/Save';
import type { FeatureSystem } from '../../game/features';
import { DAMAGE } from '../damage/config';
import { DC } from './config';
import { CounterView } from './CounterView';
import { CounterSound } from './Sound';
import { shortMoney, Tally, TICKERS, wordMoney, type TickerKey } from './Tally';

export type Tri = 'auto' | 'on' | 'off';

interface SaveShape {
  on: boolean;
  total: number;
  counts: Partial<Record<TickerKey, number>>;
  receipt: Tri;
  compact: Tri;
  fanfares: number;
}

/** ctx.features.damagecounter */
export interface DamageCounterApi {
  readonly on: boolean;
  readonly total: number;
  /** The current / most recent crash's subtotal (a crash = a burst with < crashQuietS of quiet). */
  readonly lastCrash: number;
  readonly counts: Readonly<Record<TickerKey, number>>;
  readonly chain: number;
  readonly fanfares: number;
  setOn(on: boolean): void;
  reset(): void;
  /** Add a priced line yourself (a feature with its own idea of value). */
  add(label: string, value: number, ticker?: TickerKey): void;
}

const STAMPS = ['TOTAL LOSS', 'TOTAL LOSS', 'NOT COVERED', 'ACT OF GOD', 'ACT OF GOD'];
const PLANE_LABEL: Record<string, string> = { prop: 'Prop plane', bizjet: 'Business jet', airliner: 'Airliner', jumbo: 'Jumbo jet', viper: 'Fighter jet', hammerhead: 'Fighter jet', wraith: 'Fighter jet' };
const SHIP_LABEL: Record<string, string> = { jetski: 'Jet ski', speedboat: 'Speedboat', trawler: 'Trawler', yacht: 'Yacht', ferry: 'Ferry', container: 'Container ship', tanker: 'Oil tanker', liner: 'Ocean liner', carrier: 'Aircraft carrier' };
const HIT_LABEL: Record<string, string> = { explosion: 'Blast damage', impact: 'Impact damage', fire: 'Fire damage', bullet: 'Bullet holes', beam: 'Beam damage', electric: 'Fried wiring', crush: 'Crush damage', lava: 'Lava damage', flood: 'Flood damage', shake: 'Quake damage' };
/** Sources that count as "you threw / fired it" for BULLSEYE. */
const FIRED = /^(weapons|gravitygun|missile|carmissile|jetweapons|airstrike|shootdown|hero|cannon|contraptions|spawn)/;

/**
 * Y13 · Damage counter: a just-for-fun dollar tally of everything you wreck. Listens to D01 (`damage.hit`,
 * `damage.destroyed`), D02 building drops, C03 launches, R04 pile-ups, sky traffic / ships / your own machines; with D01
 * absent the old events (`impact`, `explosion`, `npcHit`, `parkedCarHit`, `propHit`) still count. Off by default.
 * No world-space state (nothing to shift), 0 draw calls, everything runs on real time.
 */
export class DamageCounter implements FeatureSystem, DamageCounterApi {
  readonly name = 'damagecounter';
  readonly tally = new Tally();
  private view: CounterView | null = null;
  private sound: CounterSound;
  private save: FeatureSave<SaveShape> | null = null;
  private offs: (() => void)[] = [];
  private enabled = false;
  receiptMode: Tri = 'auto';
  compactMode: Tri = 'auto';
  private dirty = false;
  private saveT = 0;
  private receiptDue = -1;
  private pendingStamp: string | null = null;
  private receiptCrash = -1;
  private carDead = false;
  private wasUpside = false;
  private planeDead = false;
  private planeT = -1e9;
  private touchT = 0;
  private touch = false;
  private lastHugeT = -1e9;
  /** damageTally payload, REUSED (listeners copy what they keep). */
  private readonly tallyEv = { total: 0, delta: 0, item: '' };

  constructor(private readonly ctx: GameContext) {
    this.sound = new CounterSound(ctx);
  }

  // ── API ──
  get on(): boolean {
    return this.enabled;
  }
  get total(): number {
    return this.tally.total;
  }
  get lastCrash(): number {
    return this.tally.crash;
  }
  get counts(): Readonly<Record<TickerKey, number>> {
    return this.tally.counts;
  }
  get chain(): number {
    return this.tally.chain;
  }
  get fanfares(): number {
    return this.tally.fanfares;
  }

  setOn(on: boolean): void {
    if (on === this.enabled) return;
    this.enabled = on;
    if (on) this.view?.snap(this.tally.total);
    this.persist();
  }

  reset(): void {
    this.tally.reset();
    this.tally.fanfares = 0;
    this.view?.snap(0);
    this.view?.hideReceipt();
    this.receiptDue = -1;
    this.pendingStamp = null;
    this.persist();
  }

  add(label: string, value: number, ticker?: TickerKey): void {
    if (this.enabled) this.tally.add(label, value, { ticker });
  }

  // ── lifecycle ──
  init(): void {
    const host = document.getElementById('ui-root') ?? document.body;
    this.view = new CounterView(host);
    this.save = this.ctx.save.feature<SaveShape>('damagecounter', { on: false, total: 0, counts: {}, receipt: 'auto', compact: 'auto', fanfares: 0 });
    const d = this.save.data;
    this.enabled = !!d.on;
    this.tally.total = Number(d.total) || 0;
    for (const k of TICKERS) this.tally.counts[k] = Number(d.counts?.[k]) || 0;
    this.tally.fanfares = Number(d.fanfares) || 0;
    this.receiptMode = d.receipt === 'on' || d.receipt === 'off' ? d.receipt : 'auto';
    this.compactMode = d.compact === 'on' || d.compact === 'off' ? d.compact : 'auto';
    this.view.snap(this.tally.total);
    this.listen();
  }

  private persist(): void {
    this.dirty = false;
    this.saveT = 0;
    this.save?.update((d) => {
      d.on = this.enabled;
      d.total = this.tally.total;
      d.counts = { ...this.tally.counts };
      d.receipt = this.receiptMode;
      d.compact = this.compactMode;
      d.fanfares = this.tally.fanfares;
    });
  }

  private listen(): void {
    const ev = this.ctx.events;
    const on = <K extends string>(k: K, fn: (e: never) => void): void => {
      this.offs.push(ev.on(k as never, fn as never));
    };
    const T = this.tally;
    const V = DC.values;
    const hasD01 = (): boolean => !!this.ctx.damage;

    // ── D01: every apply() (HP lost, estimated) + every death (itemized) ──
    on('damage.hit', (e: { input: { damage?: number; impulse: number; kind: string; source?: string }; reached: number }) => {
      if (!this.enabled || !(e.reached > 0)) return;
      const ks = (DAMAGE.kindScale as Record<string, number>)[e.input.kind] ?? 1;
      const pts = e.input.damage ?? e.input.impulse * ks;
      const v = Math.min(V.hitCap, Math.max(0, pts) * V.hpShare * e.reached * V.perHp);
      if (v >= 1) T.add(HIT_LABEL[e.input.kind] ?? 'Structural damage', v, { chain: false });
    });
    on('damage.destroyed', (e: { kind: string; size: number; source: string; position: THREE.Vector3 }) => {
      if (!this.enabled) return;
      // your own car's D01 handle: priced once as "Your car" (the explosion handler below may come first or second)
      if (e.kind === 'vehicle' && this.ctx.game.mode === 'car' && this.ctx.vehicle.state.position.distanceToSquared(e.position) < 16) {
        if (!this.carDead) T.add('Your car', V.carDestroyed, { ticker: 'cars' });
        this.carDead = true;
        return;
      }
      this.destroyed(e.kind, Number(e.size) || 1, e.source ?? '');
    });

    // ── D02 building drops, W04 titans, R04 pile-ups ──
    on('citydamage.collapse', (e: { height: number }) => {
      if (!this.enabled) return;
      const h = Math.max(4, Number(e.height) || 20);
      T.add(h >= 60 ? 'Tower dropped' : 'Building dropped', Math.min(V.dropCap, h * V.footprint * V.perM3), { ticker: 'buildings' });
    });
    on('giantFall', () => this.enabled && T.add('Titan tree', V.titanTree, { ticker: 'buildings' }));
    on('traffic.crash', () => this.enabled && T.add('Traffic pile-up', V.trafficWreck, { ticker: 'cars' }));

    // ── planes & ships ──
    on('skytraffic.down', (e: { type: string }) => {
      if (!this.enabled) return;
      this.planeT = T.clock;
      T.add(PLANE_LABEL[e.type] ?? 'Plane', this.planeValue(e.type), { ticker: 'planes' });
    });
    on('planeExplosion', (e: { position: THREE.Vector3; kind: string; replay?: boolean }) => {
      if (!this.enabled || e.replay) return;
      if (!hasD01() && e.kind !== 'total' && e.kind !== 'middle' && e.kind !== 'tail') {
        T.add('Explosion damage', Math.min(V.hitCap, 60 * 60 * V.explosionPerM), { chain: false });
      }
      if (this.planeDead || this.ctx.game.mode !== 'plane') return;
      if (e.kind !== 'total' && e.kind !== 'middle' && e.kind !== 'tail' && e.kind !== 'nuke') return;
      const st = this.ctx.planes?.state;
      if (!st?.type || st.position.distanceToSquared(e.position) > 80 * 80) return;
      this.planeDead = true;
      this.planeT = T.clock;
      T.add(`Your ${PLANE_LABEL[st.type]?.toLowerCase() ?? 'plane'}`, this.planeValue(st.type), { ticker: 'planes' });
    });
    on('planeSpawned', () => (this.planeDead = false));
    on('modeChanged', () => (this.planeDead = false));
    on('ships.sunk', (e: { type: string }) => {
      if (!this.enabled) return;
      T.add(SHIP_LABEL[e.type] ?? 'Ship', DC.ships[e.type] ?? 5e6);
    });

    // ── people & animals (counted, no $: tasteful) ──
    on('ragdollLaunched', () => this.enabled && T.add('People launched', 0, { ticker: 'people' }));
    on('npcHit', () => {
      if (this.enabled && !this.ctx.features.ragdolls) T.add('People launched', 0, { ticker: 'people' });
    });
    on('animals.hit', (e: { species: string }) => {
      if (this.enabled && e.species !== 'chicken') T.add('Cows airborne', 0, { ticker: 'cows' });
    });

    // ── your car ──
    on('impact', (e: { strength: number }) => {
      if (!this.enabled || this.ctx.game.mode !== 'car') return;
      T.add('Your car · dents', e.strength * V.carImpact, { chain: e.strength > 0.4 });
    });
    on('explosion', (e: { radius: number }) => {
      if (!this.enabled) return;
      if (!this.carDead && this.ctx.game.mode === 'car' && this.ctx.vehicle.state.exploded) {
        this.carDead = true;
        T.add('Your car', V.carDestroyed, { ticker: 'cars' });
        return;
      }
      if (!hasD01()) T.add('Explosion damage', Math.min(V.hitCap, (Number(e.radius) || 5) ** 2 * V.explosionPerM), { chain: false });
    });
    on('carReset', () => {
      this.carDead = false;
      this.wasUpside = false;
    });

    // ── fallback without D01 ──
    on('parkedCarHit', (e: { speed: number }) => {
      if (this.enabled && !hasD01()) T.add('Parked cars', Math.min(V.carDestroyed, e.speed * 900), { ticker: e.speed > 20 ? 'cars' : undefined });
    });
    on('propHit', () => {
      if (this.enabled && !hasD01()) T.add('Street furniture', V.prop);
    });

    // ── "priceless": Y04 / Y05 defeats (names guessed until they land; harmless if never emitted) ──
    // TODO(Y13): align with Y04 / Y05's final event names
    for (const k of ['ufo.defeated', 'ufo.destroyed', 'kaiju.defeated', 'kaiju.down']) {
      on(k, () => this.enabled && T.add(k.startsWith('ufo') ? 'UFO · priceless' : 'Kaiju · priceless', V.priceless));
    }

    // ── receipt after a big moment ──
    on('bigMoment', (e: { score: number }) => {
      if (!this.enabled || !(Number(e.score) >= DC.receipt.minScore)) return;
      if (this.receiptDue < 0) this.receiptDue = T.clock + DC.receipt.delayS;
    });
  }

  private planeValue(type: string): number {
    const V = DC.values;
    switch (type) {
      case 'prop': return V.prop_plane;
      case 'bizjet': return V.bizjet;
      case 'airliner': return V.airliner;
      case 'jumbo': return V.jumbo;
      default: return V.fighter;
    }
  }

  private destroyed(kind: string, size: number, source: string): void {
    const T = this.tally;
    const V = DC.values;
    let big = false;
    switch (kind) {
      case 'building':
        T.add('Building', Math.min(V.dropCap, 0.4 * size * size * size * V.perM3), { ticker: 'buildings' });
        big = true;
        break;
      case 'structure':
        T.add('Structure', V.structure * Math.min(4, Math.max(0.2, size / 10)));
        big = size > 6;
        break;
      case 'wonder':
        T.add('Wonder', V.wonder, { ticker: 'buildings' });
        big = true;
        break;
      case 'tree':
        T.add(size > 14 ? 'Titan tree' : 'Trees', size > 14 ? V.titanTree : V.tree);
        break;
      case 'vehicle':
        if (size < 3.4) T.add('Cars', V.carDestroyed, { ticker: 'cars' });
        else if (size < 5.5) T.add('Trucks', V.truck, { ticker: 'cars' });
        else T.add('Buses', V.bus, { ticker: 'cars' });
        big = size >= 3.4;
        break;
      case 'trailer':
        T.add('Tankers & trailers', V.tanker, { ticker: 'cars' });
        big = true;
        break;
      case 'train':
        T.add('Train cars', V.train);
        big = true;
        break;
      case 'plane':
        if (T.clock - this.planeT < 1.5) return; // skytraffic.down / your plane already priced it
        T.add('Plane', size > 30 ? V.jumbo : size > 18 ? V.airliner : size > 9 ? V.bizjet : V.prop_plane, { ticker: 'planes' });
        big = true;
        break;
      case 'glass':
        T.add('Windows', V.window);
        break;
      case 'pipe':
        T.add('Gas mains', V.pipe);
        break;
      case 'prop':
      case 'misc':
        T.add('Street furniture', V.prop);
        break;
      default:
        return; // ships (ships.sunk prices them), creatures
    }
    if (source === 'damage.secondary') T.add('COLLATERAL', 0, { bonus: true, chain: false });
    else if (big && FIRED.test(source)) T.add('BULLSEYE', 0, { bonus: true, chain: false });
  }

  // ── every frame (real time) ──
  uiUpdate(realDt: number): void {
    const T = this.tally;
    T.tick(realDt);
    const view = this.view;
    if (!view) return;
    const ctx = this.ctx;

    // your car rolling over (+$2 000 a flip)
    if (this.enabled && ctx.game.state === 'driving' && ctx.game.mode === 'car') {
      const st = ctx.vehicle.state;
      const up = !!st.upsideDown && !st.exploded;
      if (up && !this.wasUpside) T.add('Rollover', DC.values.flip, { ticker: 'cars' });
      this.wasUpside = up;
    }

    if (T.frameDelta > 0) {
      const it = T.frameItem;
      const pl = this.tallyEv;
      pl.total = T.total;
      pl.delta = T.frameDelta;
      pl.item = it?.label ?? '';
      ctx.events.emit('damageTally', pl);
      if (T.frameDelta >= 5e7 && T.clock - this.lastHugeT > 0.6) {
        this.lastHugeT = T.clock;
        this.sound.ching();
      }
      T.frameDelta = 0;
      T.frameItem = null;
      this.dirty = true;
    }

    // milestones: once per crossing (fanfare count), sound + confetti for the highest of the frame
    if (T.crossed.length) {
      let top = -1;
      for (const i of T.crossed) {
        T.fanfares++;
        if (i > top) top = i;
        ctx.events.emit('damagecounter.milestone', { value: DC.milestones[i], index: i, total: T.total });
      }
      T.crossed.length = 0;
      this.milestone(top);
    }

    // receipt: after a bigMoment, or when a pricey crash goes quiet
    const crashKey = T.crashStart;
    if (this.receiptDue < 0 && this.receiptCrash !== crashKey && T.crash >= DC.receipt.minTotal && T.quiet >= DC.receipt.quietS) {
      this.receiptDue = T.clock;
    }
    if (this.receiptDue >= 0 && T.clock >= this.receiptDue) {
      this.receiptDue = -1;
      this.receiptCrash = crashKey;
      if (this.receiptAllowed()) {
        const r = T.recent(DC.receipt.windowS, DC.receipt.top);
        view.showReceipt(r.items, r.bonuses, r.sum, this.pendingStamp);
        if (this.pendingStamp) this.sound.stamp(0.6);
      }
      this.pendingStamp = null;
    }

    // compact pill: phones (touch-primary or narrow), checked twice a second
    if ((this.touchT -= realDt) <= 0) {
      this.touchT = 0.5;
      const root = document.getElementById('ui-root');
      this.touch = !!root && (root.classList.contains('is-touch') || root.classList.contains('is-mobile') || window.innerWidth < 640);
    }
    const compact = this.compactMode === 'on' || (this.compactMode === 'auto' && this.touch);
    const visible = this.enabled && ctx.game.state === 'driving';
    view.update(realDt, T, visible, compact, this.receiptAllowed());

    if (this.dirty && (this.saveT += realDt) > 3) this.persist();
  }

  private receiptAllowed(): boolean {
    if (this.receiptMode === 'off') return false;
    if (this.receiptMode === 'on') return true;
    return !this.ctx.ui.recMode;
  }

  private milestone(i: number): void {
    const value = DC.milestones[i];
    // T8 hook (F14): the music answers the milestone with its own fanfare stinger while it plays
    if (!this.ctx.features.music?.stinger('milestone', i)) this.sound.fanfare(i);
    this.view?.confettiBurst();
    this.ctx.events.emit('vibrate', { pattern: [40, 60, 90] });
    const stamp = STAMPS[Math.min(STAMPS.length - 1, i)];
    if (this.view?.receiptUp && this.receiptAllowed()) {
      this.view.stamp(stamp);
      this.sound.stamp(0.55);
    } else {
      this.pendingStamp = stamp;
      if (this.receiptDue < 0) this.receiptDue = this.tally.clock + 0.35;
    }
    // F06's news ticker shares the moment for the big ones
    if (DC.newsTicker && value >= 1e8) {
      const tk = (this.ctx.features as { chaos?: { tickerUi?: { push(t: string, m?: string, tag?: string): void } } }).chaos?.tickerUi;
      tk?.push(`Damage estimates rise to ${wordMoney(this.tally.total)}`, 'INSURERS', 'LIVE');
    }
    this.ctx.events.emit('toast', { text: `💸 ${shortMoney(value)} in damage!`, ms: 1800 });
  }

  /** `counter …` */
  command(args: string[], raw: string): string {
    const a = args[0] ?? '';
    const tri = (w: string | undefined): Tri | null => (w === 'on' || w === 'off' || w === 'auto' ? w : null);
    switch (a) {
      case '':
      case 'status':
        return this.status();
      case 'on':
      case 'off':
        this.setOn(a === 'on');
        return this.status();
      case 'reset':
        this.reset();
        return 'damage counter reset to $0';
      case 'receipt': {
        if (args[1] === 'show') {
          this.receiptDue = this.tally.clock;
          return 'receipt: showing the last 8 s';
        }
        const t = tri(args[1]);
        if (!t) return 'error: counter receipt on|off|auto|show';
        this.receiptMode = t;
        this.persist();
        return `receipt ${t}${t === 'auto' ? ' (hidden in recording mode)' : ''}`;
      }
      case 'compact': {
        const t = tri(args[1]);
        if (!t) return 'error: counter compact on|off|auto';
        this.compactMode = t;
        this.persist();
        return `compact pill ${t}`;
      }
      case 'add': {
        const n = Number(args[1]);
        if (!(n > 0)) return 'error: counter add <dollars> [label]';
        const label = raw.split(/\s+/).slice(3).join(' ') || 'Act of God';
        if (!this.enabled) this.setOn(true);
        this.tally.add(label, n);
        return `+${shortMoney(n)} (${label}) · total ${shortMoney(this.tally.total)}`;
      }
      default:
        return 'error: counter on|off|reset · counter receipt on|off|auto|show · counter compact on|off|auto · counter add <dollars> [label]';
    }
  }

  status(): string {
    const c = this.tally.counts;
    return `counter ${this.enabled ? 'on' : 'off'} · total ${shortMoney(this.tally.total)} · crash ${shortMoney(this.tally.crash)} · cars ${c.cars} buildings ${c.buildings} planes ${c.planes} people ${c.people} cows ${c.cows} · chain ${this.tally.chain} · fanfares ${this.tally.fanfares} · receipt ${this.receiptMode} · compact ${this.compactMode}`;
  }

  json(): Record<string, unknown> {
    const c = this.tally.counts;
    return {
      on: this.enabled,
      total: Math.round(this.tally.total),
      cars: c.cars,
      buildings: c.buildings,
      planes: c.planes,
      people: c.people,
      cows: c.cows,
      chain: this.tally.chain,
      lastCrash: Math.round(this.tally.crash),
      fanfares: this.tally.fanfares,
      receipt: this.view?.receiptUp ?? false,
    };
  }

  dispose(): void {
    if (this.dirty) this.persist();
    for (const f of this.offs) f();
    this.offs.length = 0;
    this.view?.dispose();
    this.view = null;
  }
}
