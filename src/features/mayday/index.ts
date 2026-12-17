/**
 * T7-N05 · MAYDAY: crippled airliners. One tap puts you at the yoke of a stricken airliner (both engines on fire,
 * hydraulics gone, fuel streaming, the tail torn) high over the city with the radio reading out the options: the
 * freeway, the lake, the stadium, the airport you will never reach. Whatever you pick, it does not explode on contact:
 * it belly-slides (Breakup outcome 'bellySlide'), a comet of sparks down the freeway, cars flicked aside, the structure
 * meter tearing the wings and splitting the fuselage; ditching floats and sinks; the doors open, the slides inflate
 * and the people stream out while the fire walks to the tanks. Sky planes declare their own maydays (AI). See
 * docs/part4/T7-N05.md.
 */
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerPlayable, type Playable } from '../../game/registry';
import { planePlayable } from '../../game/control/planePlayable';
import { registerMapAction } from '../../ui/map/actions';
import { registerChaosEvent } from '../chaos/registry';
import { MaydaySystem } from './System';
import { MCFG } from './config';
import { FAILURE_WORDS } from './Failures';
import { KIND_ICON } from './Sites';
import type { FailurePreset, MaydayApi, MaydayCam } from './types';

// the feature system is the public API (ctx.features.mayday)
const _api: (s: MaydaySystem) => MaydayApi = (s) => s;
void _api;
import './types';

const NAME = 'mayday';
let sys: MaydaySystem | null = null;

registerFeature({
  name: NAME,
  ids: ['T7-N05'],
  slot: 'postVehicle',
  order: 14,
  create: (ctx) => (sys = new MaydaySystem(ctx)), // ctx.features.mayday = the system (it implements MaydayApi)
});

// ── Become ▸ Planes ▸ Mayday airliner: the airliner playable with the failures armed on enter ──
registerPlayable({
  id: 'plane.mayday', name: 'Mayday airliner (both engines on fire)', icon: '📻', group: 'Planes', mode: 'plane', feature: NAME, air: true, minAgl: 1200, cruise: 86,
  get: (ctx: GameContext): Playable => {
    const base = planePlayable(ctx, 'airliner');
    return {
      id: 'plane.mayday',
      mode: 'plane',
      enter: (h) => {
        if (!sys) return base.enter(h);
        sys.enterPlayable(h);
      },
      exit: () => base.exit(),
      place: (h) => base.place(h),
      handoff: (out) => base.handoff(out),
      get focus() {
        return base.focus;
      },
      get crashed() {
        return base.crashed;
      },
    };
  },
});

// ── god menu: Chaos ▸ Mayday ──
const PRESETS: { id: FailurePreset; label: string; icon: string }[] = [
  { id: 'engines', label: 'Mayday · both engines on fire (you fly it)', icon: '🔥' },
  { id: 'hydraulics', label: 'Mayday · no hydraulics (you fly it)', icon: '🛠' },
  { id: 'fuel', label: 'Mayday · fuel out, dead stick (you fly it)', icon: '⛽' },
  { id: 'tail', label: 'Mayday · tail torn off (you fly it)', icon: '✈' },
  { id: 'random', label: 'Mayday · random double failure (you fly it)', icon: '🎲' },
];
for (const p of PRESETS) {
  registerGodItem({
    id: `mayday.${p.id}`, tab: 'chaos', section: 'Mayday', label: p.label, icon: p.icon, feature: NAME, kind: 'button',
    onPress: () => void sys?.start({ preset: p.id }).then((r) => sys && r.startsWith('error') && toastOf(r)),
    command: `mayday ${p.id}`,
  });
}
registerGodItem({
  id: 'mayday.ai', tab: 'chaos', section: 'Mayday', label: 'Mayday (AI): the nearest sky plane declares an emergency', icon: '📻', feature: NAME, kind: 'button',
  onPress: () => toastOf(sys?.aiMayday() ?? 'error: mayday is off'),
  command: 'mayday ai',
});

function toastOf(text: string): void {
  sys?.toast(text);
}

// ── map: any sky plane card ▸ Mayday (AI) / Take the yoke ──
registerMapAction({
  id: 'mayday.ai', label: 'Mayday', icon: '📻', targets: ['plane'], feature: NAME, order: 46, tone: 'danger', aliases: ['mayday'],
  doc: 'that sky plane declares an emergency and belly-lands / ditches on the best site it can reach (T7-N05)',
  when: (t) => !!sys && Number.isFinite(Number(t.id)),
  run: (t) => sys?.aiMayday(Number(t.id)) ?? 'error: mayday is off',
});
registerMapAction({
  id: 'mayday.yoke', label: 'Take the yoke (Mayday)', icon: '🧑‍✈️', targets: ['plane'], feature: NAME, order: 47, tone: 'danger', aliases: ['yoke'],
  doc: 'board that sky plane with both engines on fire: your mayday (T7-N05)',
  when: (t) => !!sys && Number.isFinite(Number(t.id)),
  run: (t) => {
    if (!sys) return 'error: mayday is off';
    void sys.start({ skyId: Number(t.id), preset: 'engines' });
    return '📻 taking the yoke';
  },
});

// ── chaos (F06): sky planes declare maydays on their own, ~1 per 25 min ──
registerChaosEvent({
  id: 'mayday', title: 'Mayday overhead', icon: '📻', feature: NAME, weight: MCFG.aiChaosWeight, minLevel: 1, cooldown: 1500, favour: false,
  needs: (ctx) => !!sys && !!ctx.skyTraffic && !(sys.ai && !sys.ai.ended),
  place: 'any', range: [800, 6000], rangeFlying: [1500, 8000],
  headline: () => 'An airliner declares an emergency overhead',
  run: () => {
    if (!sys) return null;
    const r = sys.aiMayday();
    if (r.startsWith('error')) return null;
    const s = sys;
    return { duration: 240, alive: () => !!s.ai && !s.ai.ended, cancel: () => void 0, headline: r };
  },
});

registerCodex({
  id: 'T7-N05', title: 'Mayday', pitch: 'Both engines are on fire. Pick a freeway.', category: 'Air', feature: NAME,
  controls: {
    pc: 'Tab → Chaos → Mayday (pick a failure) or Become → Planes → Mayday airliner. Normal flying (W/S A/D Q/E, Shift/Ctrl throttle). ` (or Home) = radio: next landing site (green ribbon + caret), HOLD = auto-glide (it flies the approach, "YOUR AIRCRAFT" at 150 m, keeps flying until you touch the stick). G = gear (it stays up: belly landing). Brace is automatic below 100 m. Sliding: A/D rudder + nose wheel, hold it straight. Stopped: F = evacuate.',
    pad: 'SPECIAL3 = radio (hold = auto-glide), sticks fly, INTERACT = evacuate after the stop.',
    phone: '📻 RADIO (tap = next site, hold = auto-glide), the EXIT button turns into 🛟 EVACUATE after the stop.',
  },
  actions: ['mayday.radio'],
  tryIt: 'mayday engines 1800 freeway; mayday glide',
});

// ── video maker ──
const CAMS: MaydayCam[] = ['auto', 'low', 'cabin', 'follow'];
const DOC =
  'mayday [engines|hydraulics|fuel|tail|random] [alt m] [site words: freeway|lake|sea|stadium|park|beach|airport] · start a mayday you fly · ' +
  'mayday ai [#id] (a sky plane declares one) · mayday sites · mayday radio <n> · mayday glide · mayday brace · mayday evac · ' +
  'mayday cam low|cabin|follow|auto · mayday info · mayday off';

registerAgentCommand(
  'mayday',
  (args, _raw, ctx) => {
    if (!sys) return 'error: the mayday feature is off';
    const S = sys;
    const a0 = (args[0] ?? '').toLowerCase();
    switch (a0) {
      case 'ai': {
        const w = args[1] ?? '';
        const id = w ? Number(w.replace('#', '')) : undefined;
        return S.aiMayday(id !== undefined && Number.isFinite(id) ? id : undefined);
      }
      case 'sites': {
        const L = S.sites();
        if (!L.length) return 'no landing sites yet (they refresh every 2 s in a mayday)';
        return L.map((s, i) => `${i}: ${KIND_ICON[s.kind]} ${s.name} · ${(s.dist / 1000).toFixed(1)} km · brg ${Math.round(s.bearing)} · ${s.feas}${s.cars ? ` · ${s.cars} cars` : ''}`).join('\n');
      }
      case 'radio':
        return S.radio(args[1] !== undefined ? Number(args[1]) : undefined);
      case 'glide':
        return S.glide();
      case 'brace':
        return S.brace();
      case 'evac':
      case 'evacuate':
        return S.evacuate();
      case 'cam': {
        const m = (args[1] ?? 'low') as MaydayCam;
        if (!CAMS.includes(m)) return 'error: mayday cam low|cabin|follow|auto';
        return S.setCam(m);
      }
      case 'info':
        return JSON.stringify(S.info());
      case 'off': {
        void ctx.control.become('car');
        return 'mayday over';
      }
      default: {
        // mayday [preset] [alt] [site words]
        let preset: FailurePreset = 'engines';
        let alt: number | undefined;
        const site: string[] = [];
        for (const w of args) {
          const lw = w.toLowerCase();
          if (FAILURE_WORDS[lw]) preset = FAILURE_WORDS[lw];
          else if (Number.isFinite(Number(w))) alt = Number(w);
          else site.push(lw);
        }
        void S.start({ preset, alt, site: site.length ? site : undefined }).then((r) => ctx.events.emit('toast', { text: r, ms: 2600 }));
        return `📻 mayday (${preset}${alt ? `, ${alt} m` : ''}${site.length ? `, ${site.join(' ')}` : ''}) starting…`;
      }
    }
  },
  DOC,
  { feature: NAME },
);

registerAgentState(NAME, () => sys?.info() ?? null);
