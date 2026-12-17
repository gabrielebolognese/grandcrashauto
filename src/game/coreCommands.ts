import * as THREE from 'three';
import { padLabel } from '../core/padMap';
import { featureList } from './features';
import type { GameContext, PlayerMode } from './contracts';
import { findPlayable } from './control/ControlManager';
import { blankHandoff } from './control/carPlayable';
import { registerAgentCommand, registry, type PlaceDef, type SpawnableDef } from './registry';
import { featureStateText } from './stateFormat';
import { withCompileBeforeShow } from '../core/warm';
import { SEA_ICE } from '../world/env/seaIce'; // T3 hook (B08): arrivals on the frozen sea stand on the ice

/**
 * Z00 · Core's generic commands, part of the gca language from day one: become, spawn, teleport (registry-aware,
 * the old map syntax kept), places, try, keys, registry. G02/G03/G04/G11 may replace become / spawn / teleport /
 * places / try with richer versions (registerAgentCommand(…, { override: true })). Owner: T1.
 */

const _pos = new THREE.Vector3();
const _fwd = new THREE.Vector3();
const _vel = new THREE.Vector3();
const _h = blankHandoff();
let installed = false;

export function installCoreCommands(): void {
  if (installed) return;
  installed = true;
  registerAgentCommand('become', become, 'become <id> [agl M] [speed V] · be anything registered (car, plane.jumbo, hero…), same place, speed and height · "become" alone lists them');
  registerAgentCommand('spawn', spawn, 'spawn <id> [xN] [ahead M | sky | at X Z] · spawn anything registered (x40 sky = rain it over you) · "spawn" alone lists them');
  registerAgentCommand('teleport', teleport, 'teleport <place> · go to any registered place or map place · "places" lists them · teleport at <X> <Z> [agl M] [heading deg] [speed m/s] (absolute coordinates, whatever you are)', { aliases: ['goto'], override: true });
  registerAgentCommand('places', places, 'places · every place you can teleport to (registered + map)', { override: true });
  registerAgentCommand('try', tryIt, 'try <codexId> · run the Codex TRY IT demo of a feature (try H02)');
  registerAgentCommand('keys', keys, 'keys [mode] · every key / pad / phone binding of a mode (default: the current one)');
  registerAgentCommand('registry', dump, 'registry · everything registered (features, playables, spawnables, places, codex, commands, actions, HUD buttons) with its owner');
  registerAgentCommand('fstate', featureStateText, 'fstate [filter] · every feature\'s live state (gca.json().features) as one readable line each · the filter matches keys, else paths (fstate damage · fstate pileup)');
}

// ─────────────────────────────── helpers ───────────────────────────────
function groundAt(ctx: GameContext, x: number, z: number): number {
  // T3 hook (ASK-T1-mxr3fqsy): arrival heights carve exactly (terrain otherwise skips cold highway routes far from the
  // streaming focus, which still sits at the departure point here)
  ctx.terrain?.setExact?.(true);
  try {
    let g = ctx.world.groundHeightAt(x, z);
    // T3 hook (B08): the arctic sea ice is the ground there (teleports / spawns land on it, planes arrive on their gear)
    const ice = SEA_ICE.groundAt?.(x, z) ?? null;
    if (ice !== null && ice > g) g = ice;
    return Number.isFinite(g) ? g : 0;
  } catch {
    return 0;
  } finally {
    ctx.terrain?.setExact?.(false);
  }
}

/** Where the player is and faces (LOCAL): the controllable while playing, else the camera. */
export function playerPose(ctx: GameContext): { position: THREE.Vector3; forward: THREE.Vector3; velocity: THREE.Vector3; yaw: number } {
  if (ctx.game.state === 'driving' || ctx.game.state === 'paused') {
    const h = ctx.control.handoff(_h);
    _pos.copy(h.position);
    _vel.copy(h.velocity);
    _fwd.set(Math.sin(h.yaw), 0, Math.cos(h.yaw));
    return { position: _pos, forward: _fwd, velocity: _vel, yaw: h.yaw };
  }
  const cam = ctx.engine.camera;
  _pos.copy(cam.position);
  cam.getWorldDirection(_fwd).setY(0);
  if (_fwd.lengthSq() < 1e-6) _fwd.set(0, 0, 1);
  _fwd.normalize();
  _vel.set(0, 0, 0);
  _pos.y = groundAt(ctx, _pos.x, _pos.z);
  return { position: _pos, forward: _fwd, velocity: _vel, yaw: Math.atan2(_fwd.x, _fwd.z) };
}

function findSpawnable(q: string): SpawnableDef | undefined {
  const all = registry.spawnables();
  return all.find((s) => s.id === q) ?? all.find((s) => s.id.startsWith(q + '.') || s.id.endsWith('.' + q)) ?? all.find((s) => s.id.includes(q) || s.name.toLowerCase().includes(q));
}

function findPlace(q: string, ctx: GameContext): PlaceDef | undefined {
  // Z09-g: the cached lists first (no cold sweep of every provider after a far jump), all providers only on a miss
  const pick = (all: readonly PlaceDef[]) => all.find((p) => p.id === q) ?? all.find((p) => p.id.endsWith('.' + q)) ?? all.find((p) => p.name.toLowerCase().includes(q));
  return pick(registry.placesCached(ctx)) ?? pick(registry.places(ctx));
}

const num = (s: string | undefined) => (s === undefined ? NaN : parseFloat(s));

// ─────────────────────────────── become ───────────────────────────────
function become(args: string[], _raw: string, ctx: GameContext): string {
  if (!args.length) return `become <id>: ${registry.playables().map((p) => `${p.id} (${p.name})`).join(' · ') || 'nothing registered'}`;
  const ai = args.indexOf('agl');
  const si = args.indexOf('speed');
  const agl = ai >= 0 ? num(args[ai + 1]) : undefined;
  let speed = si >= 0 ? num(args[si + 1]) : undefined;
  if (speed !== undefined && /kmh|km\/h/.test(args[si + 2] ?? args[si + 1] ?? '')) speed /= 3.6;
  const id = args.filter((_, i) => i !== ai && i !== ai + 1 && i !== si && i !== si + 1 && !/^kmh$/.test(args[i])).join(' ');
  if (!findPlayable(id)) return `error: nothing called "${id}" to become. Try: ${registry.playables().map((p) => p.id).join(', ')}`;
  const cm = ctx.control as { becomeNow?: (id: string, o?: object) => string };
  if (cm.becomeNow) return cm.becomeNow(id, { agl, speed });
  void ctx.control.become(id, { agl, speed });
  return `becoming ${id}`;
}

// ─────────────────────────────── spawn ───────────────────────────────
function spawn(args: string[], _raw: string, ctx: GameContext): string {
  if (!args.length) {
    const g = new Map<string, string[]>();
    for (const s of registry.spawnables()) g.set(s.group, [...(g.get(s.group) ?? []), s.id]);
    return g.size ? `spawn <id> [xN] [ahead M | sky | at X Z]:\n${[...g].map(([k, v]) => `  ${k}: ${v.join(' · ')}`).join('\n')}` : 'nothing spawnable registered yet';
  }
  const id = args[0];
  const def = findSpawnable(id);
  if (!def) return `error: unknown spawnable "${id}". Known: ${registry.spawnables().map((s) => s.id).join(', ') || 'none yet'}`;
  const xa = args.find((a) => /^x\d+$/.test(a));
  const n = Math.max(1, Math.min(200, xa ? parseInt(xa.slice(1), 10) : 1));
  const sky = args.includes('sky');
  const ai = args.indexOf('ahead');
  const at = args.indexOf('at');
  const me = playerPose(ctx);
  const o = ctx.origin.offset;
  const foot = Math.max(0.5, def.footprint ?? 2);
  const spacing = foot * 2.2;
  const base = new THREE.Vector3();
  if (at >= 0 && Number.isFinite(num(args[at + 1])) && Number.isFinite(num(args[at + 2]))) {
    base.set(num(args[at + 1]) - o.x, 0, num(args[at + 2]) - o.z);
  } else {
    const ahead = ai >= 0 && Number.isFinite(num(args[ai + 1])) ? num(args[ai + 1]) : sky ? 22 + Math.sqrt(n) * spacing * 0.5 : 10 + foot * 2 + Math.sqrt(n) * spacing * 0.5;
    base.copy(me.position).addScaledVector(me.forward, ahead);
  }
  let ok = 0;
  let fail = 0;
  const p = new THREE.Vector3();
  const vel = new THREE.Vector3();
  const GOLDEN = Math.PI * (3 - Math.sqrt(5));
  for (let i = 0; i < n; i++) {
    // sunflower spiral around the base point: any count spreads evenly without overlaps
    const r = n === 1 ? 0 : spacing * Math.sqrt(i + 0.5) * (sky ? 1.5 : 1);
    const a = i * GOLDEN;
    p.set(base.x + Math.cos(a) * r, 0, base.z + Math.sin(a) * r);
    const g = groundAt(ctx, p.x, p.z);
    p.y = sky ? Math.max(g, me.position.y) + 18 + ((i * 7.31) % 1) * 22 + Math.min(30, n * 0.4) : g;
    vel.set(0, sky ? -4 : 0, 0);
    const prevOwner = ctx.perf.owner;
    ctx.perf.owner = def.feature; // Z01: draw-call owner of what it adds
    try {
      // Z02: a first-of-its-kind model waits on a hidden layer while its shaders compile (no hitch when it appears)
      const yaw = me.yaw + (sky ? a : 0);
      const h = withCompileBeforeShow(ctx, () => def.spawn({ position: p.clone(), yaw, velocity: vel.clone(), how: sky ? 'sky' : 'command' }, ctx));
      if (h) ok++;
      else fail++;
    } catch (err) {
      fail++;
      if (fail === 1) console.error(`[spawn] ${def.id} threw`, err);
    } finally {
      ctx.perf.owner = prevOwner;
    }
  }
  if (!ok) return `error: ${def.name} could not spawn here${fail ? ` (${fail} refused)` : ''}`;
  ctx.events.emit('perf.prewarm', { key: `spawned:${def.id}` }); // Z02: its owner may prewarm what it will do next (blow up…)
  const where = at >= 0 ? `at ${Math.round(base.x + o.x)} ${Math.round(base.z + o.z)}` : sky ? 'falling from the sky' : `${Math.round(base.distanceTo(me.position))} m ahead`;
  return `spawned ${ok}× ${def.name} ${where}${fail ? ` (${fail} refused: budget / room)` : ''}`;
}

// ─────────────────────────────── teleport / places ───────────────────────────────
function teleport(args: string[], _raw: string, ctx: GameContext): string {
  const q = args.join(' ');
  if (!q) return 'error: teleport <place> — "places" lists them';
  if (args[0] === 'at') {
    const x = num(args[1]);
    const z = num(args[2]);
    if (!Number.isFinite(x) || !Number.isFinite(z)) return 'error: teleport at <X> <Z> [agl M] [heading deg] [speed m/s] (absolute coordinates)';
    const opt = (k: string) => {
      const i = args.indexOf(k, 3);
      const v = i >= 0 ? num(args[i + 1]) : NaN;
      return Number.isFinite(v) ? v : undefined;
    };
    return teleportTo({ id: 'at', name: `${Math.round(x)} ${Math.round(z)}`, icon: '📍', category: 'custom', feature: 'core', ax: x, az: z, arrive: { agl: opt('agl'), heading: opt('heading'), speed: opt('speed') } }, ctx);
  }
  const place = findPlace(q, ctx);
  if (place) return teleportTo(place, ctx);
  // the map's places (part 2/3 syntax, unchanged)
  const nav = ctx.nav;
  const poi = nav.pois.find((p) => p.id === q) ?? nav.pois.find((p) => p.name.toLowerCase().includes(q));
  if (!poi) return `error: unknown place. Known: ${[...registry.places(ctx).map((p) => p.id), ...nav.pois.map((p) => p.id)].join(', ')}`;
  if (ctx.game.state !== 'driving') ctx.game.play();
  if (ctx.game.mode === 'plane') return 'error: teleport works from the car — "car" first';
  const chk = (nav as { canTeleport?: (p: unknown) => { ok: boolean; reason: string } }).canTeleport?.(poi);
  if (chk && !chk.ok) return `error: ${chk.reason}`;
  nav.teleport(poi.id);
  return `teleporting to ${poi.name} (wait ~2 s)`;
}

function teleportTo(place: PlaceDef, ctx: GameContext): string {
  if (ctx.game.state !== 'driving') ctx.game.play();
  if (ctx.game.state !== 'driving') return 'error: cannot teleport now';
  const air = place.arrive?.agl ?? 0;
  const heading = place.arrive?.heading;
  const sp = place.arrive?.speed ?? 0;
  let done = false;
  // Z02: the ground query at a far-away spot (terrain + highway generation there: 100–190 ms in the hitch tour) runs
  // at full cover, not before the fade starts; absolute → local at that moment (an origin shift may happen between)
  const go = () => {
    if (done) return;
    done = true;
    ctx.perf.run('cmd:teleport', arrive); // timed under the command (it runs from the fade's timer, outside a frame)
  };
  const arrive = () => {
    try {
      const o = ctx.origin.offset;
      const x = place.ax - o.x;
      const z = place.az - o.z;
      const g = groundAt(ctx, x, z);
      const h = blankHandoff();
      h.position.set(x, place.ay !== undefined ? place.ay : g + air, z);
      h.agl = Math.max(0, h.position.y - g);
      h.grounded = h.agl < 0.5;
      h.yaw = heading !== undefined ? Math.PI - (heading * Math.PI) / 180 : place.yaw ?? 0;
      h.velocity.set(Math.sin(h.yaw) * sp, 0, Math.cos(h.yaw) * sp);
      ctx.control.place(h);
      ctx.fx.clearAll();
    } catch (err) {
      console.error('[teleport] failed', err);
    }
  };
  ctx.ui.fade(go);
  window.setTimeout(go, 1500);
  const up = place.ay !== undefined ? 0 : air;
  return `teleporting to ${place.name}${up >= 0.5 ? `, ${Math.round(up)} m up` : ''}`;
}

function places(_args: string[], _raw: string, ctx: GameContext): string {
  const reg = registry.places(ctx);
  const ps = ctx.nav.pois as { id: string; name: string; discovered?: boolean }[];
  const open = ps.filter((p) => p.discovered !== false);
  const locked = ps.filter((p) => p.discovered === false);
  const lines = [`places you can teleport to (in the car): ${[...reg.map((p) => `${p.id} = ${p.name}`), ...open.map((p) => `${p.id} = ${p.name}`)].join(' · ') || 'none'}`];
  if (locked.length) lines.push(`locked until you drive within reach: ${locked.map((p) => p.name).join(' · ')}`);
  return lines.join('\n');
}

// ─────────────────────────────── try / keys / registry ───────────────────────────────
function tryIt(args: string[], _raw: string, ctx: GameContext): string {
  const q = (args[0] ?? '').toLowerCase();
  const all = registry.codex();
  if (!q) return `try <codexId>: ${all.filter((e) => e.tryIt).map((e) => `${e.id} (${e.title})`).join(' · ') || 'no Codex entries yet'}`;
  const e = all.find((c) => c.id.toLowerCase() === q) ?? all.find((c) => c.title.toLowerCase().includes(q));
  if (!e) return `error: no Codex entry "${q}"`;
  if (!e.tryIt) return `error: ${e.title} has no TRY IT demo`;
  return `TRY IT · ${e.title}\n${ctx.commands.run(e.tryIt)}`;
}

function keys(args: string[], _raw: string, ctx: GameContext): string {
  const mode = (args[0] ?? ctx.input.actionMode) as PlayerMode; // walking an airliner cabin = foot (what works there)
  const rows = ctx.input
    .bindings()
    .filter((b) => b.modes === 'all' || b.modes.includes(mode) || (mode !== 'car' && mode !== 'plane' && b.modes[0] === 'every mode but car / plane'));
  // U01: pad shown as physical (logical): "RB (FIRE)", "View+D↑ (MAP)", "Y hold (RESET)"
  return [`KEYS · mode ${mode}`, ...rows.map((b) => `  ${b.label.padEnd(30)} ${b.keys.join(' ') || '-'}${b.pad.length ? ` · pad ${b.pad.map((x) => `${padLabel(x)} (${x})`).join(' ')}` : ''}${b.touch ? ` · phone ${b.touch}` : ''}  (${b.id}${b.builtin ? ', core' : ''})`)].join('\n');
}

function dump(_args: string[], _raw: string, ctx: GameContext): string {
  const L: string[] = [];
  const fs = featureList();
  L.push(`FEATURES (${fs.length}) ${fs.map((f) => `${f.name}[${f.slot}${f.order ? ` ${f.order}` : ''}]${f.ids?.length ? ` ${f.ids.join(',')}` : ''}${ctx.features[f.name as keyof typeof ctx.features] ? '' : ' (not created)'}`).join(' · ') || '-'}`);
  L.push(`PLAYABLES ${registry.playables().map((p) => `${p.id} (${p.feature})`).join(' · ') || '-'}`);
  L.push(`SPAWNABLES ${registry.spawnables().map((p) => `${p.id} (${p.feature})`).join(' · ') || '-'}`);
  L.push(`PLACES ${registry.places(ctx).map((p) => `${p.id} (${p.feature})`).join(' · ') || '-'}`);
  L.push(`CODEX ${registry.codex().map((p) => `${p.id} (${p.feature})`).join(' · ') || '-'}`);
  L.push(`COMMANDS ${registry.commands().map((c) => `${c.name}${c.aliases.length ? `/${c.aliases.join('/')}` : ''} (${c.feature})`).join(' · ')}`);
  L.push(`GOD ITEMS ${registry.godItems().map((g) => `${g.tab}:${g.id} (${g.feature})`).join(' · ') || '-'}`);
  L.push(`BOOKMARK PARTS ${[...registry.bookmarkParts().keys()].join(' · ') || '-'}`);
  L.push(`ACTIONS ${ctx.input.bindings().filter((b) => !b.builtin).map((b) => `${b.id} [${b.keys.join(' ')}${b.pad.length ? ` | ${b.pad.join(' ')}` : ''}] ${b.modes === 'all' ? 'all' : b.modes.join('/')}`).join(' · ') || '-'}`);
  const hud = (ctx.ui as { hudButtons?: () => readonly { id: string; slot: string; modes: readonly string[] | 'all' }[] }).hudButtons?.() ?? [];
  L.push(`HUD ${hud.map((b) => `${b.id}@${b.slot} ${b.modes === 'all' ? 'all' : b.modes.join('/')}`).join(' · ') || '-'}`);
  const st = Object.keys(registry.agentState(ctx));
  L.push(`AGENT STATE ${st.join(' · ') || '-'}`);
  return L.join('\n');
}
