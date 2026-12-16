/**
 * G12 · Wonders & discovery (T2). Every landmark gets a name, a pin and a picture: horizon labels fade in over anything
 * big out there ("🌉 Arch of Dusk · 18 km"), tap / click one for its card: Take me there in a jet (a Viper 6 km out,
 * nose on it, 900 km/h, behind G02's warp) · Crash a jumbo into it (the agent's homing dive) · Teleport · Map. Seen
 * places get a ✓ (save), wrecks are counted, the first sight of a wonder plays a 3 s postcard that becomes its
 * thumbnail. God menu: Teleport → Wonders (thumbnails, sorted by distance, the same buttons). Map: the place card gets
 * the same two actions. Files: Catalog.ts, Labels.ts, Thumbs.ts, Postcard.ts, WondersUi.ts, wonders-ui.css.
 */
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem } from '../../game/registry';
import { registerMapAction } from '../../ui/map/actions';
import { WUI } from './config';
import { compassOf, kmText, type WonderEntry } from './Catalog';
import { JETS, WondersUi, type WondersUiApi } from './WondersUi';

const NAME = 'wondersUi';

declare module '../../game/features' {
  interface FeatureMap {
    wondersUi: WondersUiApi;
  }
}

let sys: WondersUi | null = null;

registerFeature({
  name: NAME,
  ids: ['G12'],
  slot: 'postCamera',
  order: 60,
  create(ctx: GameContext) {
    sys = new WondersUi(ctx);
    ctx.features.wondersUi = sys;
    return sys;
  },
});

// ─────────────────────────────── commands (video maker) ───────────────────────────────
const line = (e: WonderEntry, s: WondersUi) =>
  `${e.id} · ${e.icon} ${e.name} · ${e.kindLabel} · ${kmText(e.d)} ${compassOf(e.bearing)} (${e.bearing}°) · ${Math.round(e.height)} m tall${s.isSeen(e.id) ? ' · ✓ seen' : ''}${s.wrecks(e.id) ? ` · destroyed ${s.wrecks(e.id)}×` : ''}${e.state ? ` · ${e.state}` : ''}`;

// T1 hook (HEALTH-511): was 'landmarks', which W05 (src/features/landmarks) also registers (boot error, this one was
// ignored); now `sights` (`wonders` is S01's), and W05's `landmarks <kind word>` forwards here.
const LANDMARKS_DOC = 'sights [kind] · the nearest named place of every kind (wonders, giants, islands, airports, towns, sites) with distance / bearing / seen / wrecks; with a kind (arch, pyramid, sentinel, tether, ringwall, monoliths, giant, island, airport, city, site): the 10 nearest of it';
registerAgentCommand(
  'sights',
  (args, _raw, ctx) => {
    if (!sys) return 'error: wonders-ui is off';
    sys.catalog.refresh();
    const list = sys.catalog.list;
    if (!list.length) return 'no landmarks known yet (try again in a second)';
    const kind = (args[0] ?? '').toLowerCase().replace(/s$/, '');
    if (kind) {
      const m = list.filter((e) => e.kind === kind || e.kind === `${kind}s` || e.kindLabel.toLowerCase().includes(kind)).slice(0, 10);
      if (!m.length) return `no ${kind} within ${Math.round(sys.catalog.list[sys.catalog.list.length - 1].d / 1000)} km`;
      return [`${m.length} × ${kind} (jet to <id> · jumbo into <id>):`, ...m.map((e) => line(e, sys!))].join('\n');
    }
    const by = new Map<string, WonderEntry>();
    for (const e of list) if (!by.has(e.kind)) by.set(e.kind, e);
    void ctx;
    return [`${list.length} landmarks within reach, the nearest of each kind (jet to <id|name> · jumbo into <id|name> · labels on):`, ...[...by.values()].map((e) => line(e, sys!))].join('\n');
  },
  LANDMARKS_DOC,
  { feature: NAME },
);

const JET_DOC = 'jet to <id | name | kind> [viper|hammerhead|wraith] · take me there in a jet: a fade, then you fly a jet 6 km out on the line from you to it, at clamp(0.6 × its height, 300, 3000) m, nose on it at 900 km/h (the last jet is remembered) · e.g. jet to nearest arch wraith';
registerAgentCommand(
  'jet',
  (args) => {
    if (!sys) return 'error: wonders-ui is off';
    const w = args[0] === 'to' ? args.slice(1) : args;
    const type = w.find((a) => (JETS as readonly string[]).includes(a));
    const q = w.filter((a) => a !== type).join(' ');
    if (!q) return `error: ${JET_DOC}`;
    return sys.jetTo(q, type);
  },
  JET_DOC,
  { feature: NAME },
);

const JUMBO_DOC = `jumbo into <id | name | kind> · crash a jumbo into it: you fly a jumbo on the homing dive (fly jumbo target …), impact in ≈ ${WUI.jumboEta} s, coming from your side · e.g. jumbo into tether`;
registerAgentCommand(
  'jumbo',
  (args) => {
    if (!sys) return 'error: wonders-ui is off';
    const w = args[0] === 'into' || args[0] === 'at' || args[0] === 'on' ? args.slice(1) : args;
    if (!w.length) return `error: ${JUMBO_DOC}`;
    return sys.jumboInto(w.join(' '));
  },
  JUMBO_DOC,
  { feature: NAME },
);

const LABELS_DOC = 'labels on|off|auto · horizon labels: on = also in recording mode (?rec), off = hidden, auto = the setting';
registerAgentCommand(
  'labels',
  (args) => {
    if (!sys) return 'error: wonders-ui is off';
    const a = args[0] ?? '';
    if (a === 'on') sys.labels.forced = true;
    else if (a === 'off') sys.labels.forced = false;
    else if (a === 'auto') sys.labels.forced = null;
    else return `labels ${sys.labels.forced === null ? 'auto' : sys.labels.forced ? 'on' : 'off'} · showing ${sys.labels.shownNames.join(', ') || 'none'} · ${LABELS_DOC}`;
    return `horizon labels ${a}`;
  },
  LABELS_DOC,
  { feature: NAME },
);

const PC_DOC = 'postcard [on|off|<id|name>] · the 3 s postcard shot the first time a wonder comes within 10 km (on / off; a name plays one now)';
registerAgentCommand(
  'postcard',
  (args) => {
    if (!sys) return 'error: wonders-ui is off';
    const a = args.join(' ');
    if (a === 'on' || a === 'off') {
      sys.setPostcards(a === 'on');
      return `postcards ${a}`;
    }
    if (!a) return `postcards ${sys.postcardsOn() ? 'on' : 'off'} · ${sys.postcard.shown} shown · ${PC_DOC}`;
    const e = sys.catalog.find(a);
    if (!e) return 'error: no such landmark (landmarks lists them)';
    return sys.postcard.begin(e) ? `postcard: ${e.name}` : 'error: the camera is busy (menu, replay, another shot)';
  },
  PC_DOC,
  { feature: NAME, aliases: ['postcards'] },
);

registerAgentState('wonders-ui', () => sys?.json() ?? null);

// ─────────────────────────────── map card actions (U02) ───────────────────────────────
const onEntry = (t: { id?: string }) => (sys && t.id ? sys.catalog.byId.get(t.id) ?? null : null);
registerMapAction({
  id: 'wonders.jet',
  label: 'Jet there',
  icon: '✈',
  targets: ['place'],
  feature: NAME,
  order: 6,
  tone: 'primary',
  aliases: ['jet'],
  doc: 'take me there in a jet (6 km out, nose on it)',
  when: (t) => !!onEntry(t),
  run: (t) => {
    const e = onEntry(t);
    return e && sys ? sys.jetTo(e) : 'error: not a landmark';
  },
});
registerMapAction({
  id: 'wonders.jumbo',
  label: 'Crash a jumbo into it',
  icon: '🛫',
  targets: ['place'],
  feature: NAME,
  order: 7,
  tone: 'danger',
  aliases: ['jumbo'],
  doc: 'crash a jumbo into it (homing dive)',
  when: (t) => !!onEntry(t),
  run: (t) => {
    const e = onEntry(t);
    return e && sys ? sys.jumboInto(e) : 'error: not a landmark';
  },
});

// ─────────────────────────────── god menu + Codex ───────────────────────────────
registerGodItem({
  id: 'wondersUi.labels', tab: 'world', section: 'Wonders', label: 'Horizon labels', icon: '🏷️', feature: NAME, kind: 'toggle',
  get: () => !!WUI.labels,
  set: (v) => {
    WUI.labels = !!v;
  },
  command: 'labels on',
});
registerGodItem({
  id: 'wondersUi.postcards', tab: 'world', section: 'Wonders', label: 'Postcard on first sight', icon: '🖼️', feature: NAME, kind: 'toggle',
  get: () => sys?.postcardsOn() ?? !!WUI.postcards,
  set: (v) => sys?.setPostcards(!!v),
  command: 'postcard on',
});

registerCodex({
  id: 'G12',
  title: 'Wonders & discovery',
  pitch: 'See it on the horizon, be there in two seconds.',
  category: 'Places',
  feature: NAME,
  controls: {
    pc: 'Click a horizon label → Take me there in a jet · Crash a jumbo into it · Teleport · Map. Tab → Teleport → Wonders (thumbnails, nearest first).',
    pad: 'A label shows MAP: View + ↑ opens the map on its card (Jet there / Crash a jumbo). GOD → Teleport → Wonders.',
    phone: 'Tap a horizon label for its card. ☰ GOD → Teleport → Wonders. Map pins open the same card.',
  },
  tryIt: 'labels on; jet to nearest arch viper',
  caption: { pc: 'Click a label on the horizon', pad: 'View + ↑: the map opens on the label', phone: 'Tap a label on the horizon' },
  icon: '🏛️',
});
