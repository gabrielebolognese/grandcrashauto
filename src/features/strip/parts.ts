import { Fountain } from './fountain';
import { Roulette } from './roulette';
import { Show } from './show';
import { SlotMachine } from './slot';
import { StripSound } from './sound';
import { StripTraffic } from './traffic';
import { StripCrowds } from './crowd';
import { DiceStack } from './dice';
import type { Strip } from './Strip';

/** T5-N04 · the gameplay parts of a strip (created before its near build: they add movers to the batch). */
export function attachParts(s: Strip): void {
  s.sound = new StripSound(s.ctx);
  s.roulette = new Roulette(s);
  s.slot = new SlotMachine(s);
  s.fountain = new Fountain();
  s.show = new Show();
  s.crowds = new StripCrowds();
  s.parts.push(s.roulette, s.slot, s.fountain, s.show, new StripTraffic(), s.crowds, new DiceStack());
}
