import { CONFIG } from '../../config';
import type { GameContext } from '../../game/contracts';
import { h } from '../dom';

/**
 * U03 · Cinematic moments: letterbox bars + a clean frame. `ui.setCinematic(owner, on)` is reference-counted by owner
 * ('F03' director, 'F08', 'F12' replay export, 'G15' photo mode, 'P02'…); core adds its own automatic owners:
 *  - 'nuke'   a planeExplosion of kind 'nuke' (real-time CONFIG.ui.hud.nukeCineS),
 *  - 'replay' while ctx.replay.active,
 *  - 'slowmo' while a deep, long slow-mo dip runs (game.slowMoCinematic: a feature's big moment).
 * The automatic ones are off in the 'full' HUD density (today's behaviour). While shown, `#ui-root.cinematic` hides
 * every HUD layer except toasts / `.keep` (hud.css, U03 section); the bars are two divs animated with
 * `transform: scaleY` (compositor only). Minimum on-time CONFIG.ui.hud.cineMinOnS (no flicker). Bars only while
 * the game state is 'driving'; going back to the menu / title / garage clears every owner. Owner: T1.
 */
export class Cinematic {
  readonly el: HTMLDivElement;
  private owners = new Set<string>();
  private shown = false;
  private shownAt = 0;
  private nukeT = 0;
  private auto = { replay: false, slowmo: false };

  /** Built in UI's constructor (owners may call setCinematic from create()); `#ui-root` = the bars' parent. */
  constructor(private readonly ctx: GameContext) {
    this.el = h('div', { class: 'u03-bars', 'aria-hidden': 'true' }, h('i', { class: 'cb-top' }), h('i', { class: 'cb-bot' }));
    ctx.events.on('planeExplosion', ({ kind, replay }) => {
      if (kind === 'nuke' && !replay && this.autoOn()) this.nukeT = Math.max(this.nukeT, CONFIG.ui.hud.nukeCineS);
    });
    ctx.events.on('stateChanged', ({ to }) => {
      if (to === 'menu' || to === 'title' || to === 'garage') this.clear();
    });
    // a respawn behind the fade: bars nobody holds any more go at once (no minimum on-time on the fresh car)
    ctx.events.on('carReset', () => {
      if (this.shown && this.owners.size === 0) this.apply(false);
    });
  }

  /** Any owner is on and the bars are up. */
  get active(): boolean {
    return this.shown;
  }

  /** Owners currently holding the cinematic (agent state / `cinematic` report). */
  ownerList(): string[] {
    return [...this.owners];
  }

  set(owner: string, on: boolean): void {
    const key = String(owner || 'anon');
    if (on) this.owners.add(key);
    else this.owners.delete(key);
  }

  /** Every owner off, bars gone at once. */
  clear(): void {
    this.owners.clear();
    this.nukeT = 0;
    this.auto.replay = this.auto.slowmo = false;
    if (this.shown) this.apply(false);
  }

  private autoOn(): boolean {
    return this.ctx.settings.values.hudDensity !== 'full';
  }

  /** Per frame (real seconds). */
  update(realDt: number, driving: boolean): void {
    const { ctx } = this;
    const auto = this.autoOn();
    if (this.nukeT > 0) {
      this.nukeT -= realDt;
      this.set('nuke', this.nukeT > 0);
    }
    const replay = auto && !!ctx.replay?.active;
    if (replay !== this.auto.replay) {
      this.auto.replay = replay;
      this.set('replay', replay);
    }
    const slow = auto && !!ctx.game.slowMoCinematic;
    if (slow !== this.auto.slowmo) {
      this.auto.slowmo = slow;
      this.set('slowmo', slow);
    }
    const want = driving && this.owners.size > 0;
    if (want && !this.shown) this.apply(true);
    else if (!want && this.shown && (!driving || performance.now() - this.shownAt >= CONFIG.ui.hud.cineMinOnS * 1000)) this.apply(false);
  }

  private apply(on: boolean): void {
    this.shown = on;
    if (on) this.shownAt = performance.now();
    this.el.classList.toggle('on', on);
    this.el.parentElement?.classList.toggle('cinematic', on);
  }
}
