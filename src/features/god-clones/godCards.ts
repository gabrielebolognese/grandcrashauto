import type { GodItem } from '../../game/registry';
import { hayOf, type BuildEnv, type Card } from '../god/model';

/**
 * Y12 × G01 · Spawn tab → "Clone army" group: the count slider and the behaviour choice the two G04 cards (Hero clone
 * army / My character army, same group) spawn with, a one-tap scene, and Finale / Dismiss while an army is out.
 */
export function cloneCards(env: BuildEnv): Card[] {
  const { ctx } = env;
  const api = ctx.features.clones;
  if (!api) return [];
  const out: Card[] = [];
  const base = (id: string, rank: number, icon: string, name: string, hint: string, detail: string, accent: string): Card => ({
    key: `spawn:clones.${id}`,
    tab: 'spawn',
    id: `clones.${id}`,
    group: 'Clone army',
    groupRank: 10,
    rank,
    icon,
    name,
    hint,
    detail,
    kind: 'go',
    feature: 'clones',
    hay: hayOf(name, 'clone army clones copies hero swarm', id, hint),
    accent,
    command: () => '',
    run: () => '',
  });
  const max = api.maxCount();
  const countItem: GodItem = {
    id: 'clones.count', tab: 'world', label: 'Clone count', icon: '🔢', feature: 'clones', kind: 'slider',
    min: 10, max, step: 5,
    get: () => Math.min(max, api.opts.count),
    set: (v) => api.setOpt('count', Number(v)),
    command: `clones ${Math.min(max, api.opts.count)} hero`,
  };
  const count = base('count', 1, '🔢', 'Clone count', `${Math.min(max, api.opts.count)} clones per army`, `How many clones blink in (10–${max}). The Hero clone army / My character army cards and U use it.`, '#ffe39a');
  count.kind = 'slider';
  count.item = countItem;
  count.command = () => `clones ${Math.min(max, api.opts.count)} hero`;
  out.push(count);
  const behItem: GodItem = {
    id: 'clones.behaviour', tab: 'world', label: 'Clone behaviour', icon: '🎯', feature: 'clones', kind: 'choice',
    options: [{ value: 'attack', label: 'Attack the target' }, { value: 'guard', label: 'Guard me' }],
    get: () => api.opts.behaviour,
    set: (v) => api.setOpt('behaviour', String(v)),
    command: 'clones guard',
  };
  const beh = base('behaviour', 2, '🎯', 'Clone behaviour', api.opts.behaviour === 'guard' ? 'guard me' : 'attack the target', 'Attack = they go for the target (the Where chip: crosshair or a map pick) · Guard me = they circle you 30–60 m out and hit whatever comes within 200 m.', '#9ee0c8');
  beh.kind = 'choice';
  beh.item = behItem;
  beh.command = () => (api.opts.behaviour === 'guard' ? 'clones guard' : 'clones charge crosshair');
  out.push(beh);
  const scene = base('tower', 3, '🌆', 'Heroes on the tallest tower', 'one tap: 60 heroes', 'Sixty hero clones blink in round you and fall on the tallest tower in sight: ki volleys, dive punches straight through it, Nova Beams.', '#ffb38a');
  scene.command = () => `clones ${Math.min(60, max)} hero at tallest tower`;
  scene.run = () => ctx.commands.run(scene.command());
  scene.goLabel = 'Send them';
  out.push(scene);
  const jam = base('jam', 4, '🚗', 'Charge the traffic', 'one tap: 40 of you', 'Forty copies of your character sprint for the nearest traffic and throw themselves at every car and person on the way.', '#ff7a6b');
  jam.command = () => 'clones 40 me charge nearest traffic';
  jam.run = () => ctx.commands.run(jam.command());
  jam.goLabel = 'Charge';
  out.push(jam);
  if (api.alive) {
    const n = api.count;
    const fin = base('finale', 5, api.kind === 'hero' ? '☀' : '🗻', api.kind === 'hero' ? 'Finale: the Army Orb' : 'Finale: the pile', `${n} ${api.kind === 'hero' ? 'heroes' : 'clones'} out · ${api.phase}`, api.kind === 'hero' ? 'Every hero clone flies 300 m above the target, spirals in and becomes ONE Sky Orb (up to 250 m), dropped on it.' : 'Everyone sprints to the target and leaps into one giant pile, in slow motion.', '#ffe39a');
    fin.command = () => 'clones finale';
    fin.run = () => api.finale();
    fin.goLabel = 'Finale';
    out.push(fin);
    const dis = base('dismiss', 6, '🫡', 'Dismiss the clones', `${n} out`, 'They turn to the camera, salute and blink out one after another. Reset (R) removes them at once.', '#bfe0ff');
    dis.command = () => 'clones dismiss';
    dis.run = () => api.dismiss();
    dis.goLabel = 'Dismiss';
    out.push(dis);
  }
  return out;
}
