/**
 * Y13 · Damage counter: a slot-machine dollar tally of everything you wreck, tickers (cars, buildings, planes, people,
 * cows), CHAIN ×n, milestone fanfares + confetti + adjuster stamps, an itemized receipt after big moments. Off by
 * default: Tab → World → Damage counter, or `counter on`. Pure fun: no goals, no unlocks, no gameplay effect.
 */
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem } from '../../game/registry';
import { DamageCounter, type DamageCounterApi } from './DamageCounter';

const NAME = 'damagecounter';

declare module '../../core/events' {
  interface GameEvents {
    /** Y13: once per frame while things are being priced (R06 heat, F12 title card, F14 victory lap). item = the
     *  frame's biggest line ("Jumbo jet", "Blast damage"…). */
    damageTally: { total: number; delta: number; item: string };
    /** Y13: the total crossed a milestone ($1M, $10M, $100M, $1B, $1T): F14 may answer with its stinger. */
    'damagecounter.milestone': { value: number; index: number; total: number };
  }
}

declare module '../../game/features' {
  interface FeatureMap {
    damagecounter: DamageCounterApi;
  }
}

let sys: DamageCounter | null = null;
registerFeature({ name: NAME, ids: ['Y13'], slot: 'postCamera', create: (ctx) => (sys = new DamageCounter(ctx)) });

registerCodex({
  id: 'Y13',
  title: 'Damage counter',
  pitch: "A number that goes up when things go boom. That's it.",
  category: 'Spectacle',
  feature: NAME,
  controls: {
    pc: 'Tab → World → Damage counter (on / off / reset). The tally sits top-centre: digits roll, CHAIN ×n for quick strings of wreckage, a receipt slides in after big moments',
    pad: 'GOD → World → Damage counter',
    phone: '☰ GOD → World → Damage counter · a compact $ pill at the top: tap it to see the tickers for 4 s',
  },
  tryIt: 'counter reset; counter on; blast huge ahead 200',
});

registerGodItem({
  id: 'damagecounter.on', tab: 'world', section: 'Damage counter', label: 'Damage counter', icon: '💸', feature: NAME, kind: 'toggle',
  get: () => !!sys?.on, set: (v) => sys?.setOn(!!v), command: 'counter on',
});
registerGodItem({
  id: 'damagecounter.reset', tab: 'world', section: 'Damage counter', label: 'Reset damage counter', icon: '🧾', feature: NAME, kind: 'button',
  onPress: () => sys?.reset(), command: 'counter reset',
});
registerGodItem({
  id: 'damagecounter.receipt', tab: 'world', section: 'Damage counter', label: 'Receipt card', icon: '🧾', feature: NAME, kind: 'choice',
  options: [
    { value: 'auto', label: 'Auto (not while recording)' },
    { value: 'on', label: 'Always' },
    { value: 'off', label: 'Never' },
  ],
  get: () => sys?.receiptMode ?? 'auto', set: (v) => sys?.command(['receipt', String(v)], ''), command: 'counter receipt on',
});

registerAgentCommand(
  'counter',
  (args, raw) => sys?.command(args, raw) ?? 'error: the damage counter is not running',
  'counter on|off|reset · counter receipt on|off|auto|show · counter compact on|off|auto · counter add <dollars> [label] — Y13 dollar tally of the wreckage (off by default)',
  { feature: NAME, aliases: ['damagecounter'] },
);
registerAgentState(NAME, () => sys?.json() ?? null);
