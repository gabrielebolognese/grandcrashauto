import type { GameContext } from '../../game/contracts';

/** H09 · Vantor's short lines (toasts). Original text; at most one every few seconds (bigger moments force one). */
const LINES: Record<string, readonly string[]> = {
  spawn: ['VANTOR: Found you, Kestrel.', 'VANTOR: This city is our arena now.', 'VANTOR: Show me everything.'],
  knock: ['VANTOR: Stay down.', 'VANTOR: Is that all your ki?', 'VANTOR: Get up. Again.'],
  hurt: ['VANTOR: Better.', 'VANTOR: That one I felt.', 'VANTOR: Now we are talking.'],
  ascend: ['VANTOR: Crimson. Watch closely.', 'VANTOR: Enough warming up.'],
  eclipse: ['VANTOR: ECLIPSE. No more holding back.', 'VANTOR: Let the sky go dark.'],
  arena: ['VANTOR: Running? The fight is HERE.', 'VANTOR: Back to where we started.'],
  throw: ['VANTOR: Catch.', 'VANTOR: Heads up.'],
  ship: ['VANTOR: Let us see you stop THIS.', 'VANTOR: The harbour sends its regards.'],
  clash: ['VANTOR: Push, then!', 'VANTOR: Our beams, our wills.'],
  defeat: ['VANTOR: ...Next time.', 'VANTOR: You got lucky. I will be back.'],
  idle: ['VANTOR: Fight me as yourself, not in that.', 'VANTOR: Come out and fight.'],
};

export type TauntKind = keyof typeof LINES;

export class Taunts {
  private last = -99;
  private n = 0;

  constructor(private ctx: GameContext) {}

  say(kind: TauntKind, now: number, force = false): void {
    if (!force && now - this.last < 6) return;
    const list = LINES[kind];
    if (!list?.length) return;
    this.last = now;
    const text = list[this.n++ % list.length];
    this.ctx.events.emit('toast', { text, ms: 2200 });
  }
}
