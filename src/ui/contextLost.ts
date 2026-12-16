import type { GameContext } from '../game/contracts';
import { h } from './dom';

/**
 * Z07 · WebGL context loss (phones under memory pressure, a GPU driver reset, the tab evicted on iOS). The engine
 * prevents the default (keeps the page), stops its loop and calls `onContextLost`; this overlay pauses the game and
 * shows "Tap to restore". The tap saves the moment as a G14 bookmark code (place, playable, speed, clock, weather and
 * every bookmark part; the entry itself is removed again from the player's list) into sessionStorage, reloads the
 * page, and `takeContextRestore()` (Game.start) autostarts + loads it. Without G14: a plain reload into the game.
 */

const KEY = 'gca.ctxRestore';
const MAX_AGE_MS = 10 * 60 * 1000;

interface RestoreNote {
  code: string | null;
  t: number;
}

let shown = false;

export function installContextLoss(ctx: GameContext): void {
  ctx.engine.onContextLost = () => {
    if (shown) return;
    shown = true;
    try {
      if (ctx.game.state === 'driving') ctx.game.pause();
    } catch {
      /* the overlay matters more */
    }
    const btn = h('button', { class: 'ctx-lost-btn', type: 'button' }, 'Tap to restore');
    const el = h(
      'div',
      { class: 'ctx-lost', role: 'dialog', 'aria-live': 'assertive' },
      h('div', { class: 'ctx-lost-card' }, h('div', { class: 'ctx-lost-icon' }, '⚡'), h('div', { class: 'ctx-lost-title' }, 'Graphics took a breather'), h('div', { class: 'ctx-lost-text' }, 'The phone reclaimed the GPU. Your spot is saved: tap to jump straight back in.'), btn),
    );
    const go = (e: Event) => {
      e.preventDefault();
      e.stopPropagation();
      restoreNow(ctx);
    };
    el.addEventListener('pointerup', go);
    el.addEventListener('click', go);
    window.addEventListener('keydown', go, { once: true });
    document.body.appendChild(el);
  };
}

let restoring = false;

/** Save a bookmark of this moment (if G14 is there) and reload. */
export function restoreNow(ctx: GameContext): void {
  if (restoring) return;
  restoring = true;
  let code: string | null = null;
  try {
    const bm = ctx.features.bookmarks;
    if (bm) {
      const e = bm.save('Restored after a graphics reset');
      if (typeof e !== 'string') {
        code = e.code;
        bm.remove(e); // a temporary code, not a bookmark the player made
      }
    }
  } catch (err) {
    console.warn('[ctx-restore] bookmark failed', err);
  }
  try {
    const note: RestoreNote = { code, t: Date.now() };
    sessionStorage.setItem(KEY, JSON.stringify(note));
  } catch {
    /* private mode: plain reload */
  }
  try {
    ctx.save.flush();
  } catch {
    /* reload anyway */
  }
  location.reload();
}

/**
 * Boot side (Game.start): a restore note left by the tap → true (the caller autostarts), and the bookmark loads
 * once the game reaches 'driving'. Consumed once; stale notes (> 10 min) are ignored.
 */
export function takeContextRestore(ctx: GameContext): boolean {
  let note: RestoreNote | null = null;
  try {
    const raw = sessionStorage.getItem(KEY);
    if (!raw) return false;
    sessionStorage.removeItem(KEY);
    note = JSON.parse(raw) as RestoreNote;
  } catch {
    return false;
  }
  if (!note || !(Date.now() - note.t < MAX_AGE_MS)) return false;
  const code = note.code;
  if (code) {
    const off = ctx.events.on('stateChanged', ({ to }) => {
      if (to !== 'driving') return;
      off();
      // next frame: the play() that got us here finishes first (camera snap, spawn)
      window.setTimeout(() => {
        const r = ctx.features.bookmarks?.load(code) ?? 'error: bookmarks unavailable';
        ctx.events.emit('toast', { text: r.startsWith('error') ? 'Graphics restored' : '⚡ Graphics restored: back where you were', ms: 2600 });
      }, 60);
    });
  } else {
    window.setTimeout(() => ctx.events.emit('toast', { text: 'Graphics restored', ms: 2200 }), 400);
  }
  return true;
}
