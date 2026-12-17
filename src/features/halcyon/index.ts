/**
 * T7-N02 · HALCYON: a 430 m flying aircraft carrier on twelve ducted fans in six pods, cruising at 900 m over the
 * endless world with a full deck (eight jets, two helis, flak, a crew). A place (land on it: the wire catches you; F
 * next to a parked jet = catapult off the bow), a playable (Become ▸ Other ▸ Halcyon), a boss (shoot it: it turns
 * broadside, scrambles jets, opens flak) and the biggest crash in the game (lose three pods or abandon ship: it lists,
 * the deck empties over the edge, it comes down and breaks into five burning sections that plough through a city).
 * See docs/part4/T7-N02.md. Files: Halcyon (ship + flight + pods), Deck (deck items, trap / catapult), Fall (pieces,
 * sections, plough), Fighters (escorts / scramble), Cam, Sound, model (geometry), System (everything together).
 */
import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registerFeature, type FeatureSystem } from '../../game/features';
import {
  registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerPlace, registerPlayable, registerSpawnable,
  registerTargetProvider, type PlaceDef, type SpawnHandle,
} from '../../game/registry';
import { skyGround, naturalHeightAbs } from '../../missiles/ground';
import { len2 } from '../../core/math';
import { HCFG } from './config';
import { HalcyonSystem } from './System';
import { DECK_Y } from './model';
import type { Halcyon } from './Halcyon';
import type { ShotKind } from './Cam';

const NAME = 'halcyon';

/** ctx.features.halcyon */
export interface HalcyonApi {
  /** A Halcyon at a LOCAL point (y = altitude; default 900 m over the ground), heading yaw. Its id. */
  spawn(pose?: { pos: THREE.Vector3; yaw: number } | null, opts?: { hostile?: boolean }): number;
  list(): { id: number; ax: number; az: number; alt: number; falling: boolean; split: boolean; hostile: boolean }[];
  /** Crash one on ABSOLUTE (ax, az): the nearest flies there (a new one comes 2.6 km out) and fails over it. Report. */
  doom(ax: number, az: number, name?: string): string;
  cutPod(id: number, n: number): boolean;
  abandon(id: number): boolean;
  /** Deck top centre (LOCAL) + heading of ship id. */
  deckPose(id: number, out: THREE.Vector3): number | null;
  /** `catapult` on a Halcyon ('' = not ours). */
  catapult(): string;
  /** F on foot next to a parked deck jet. */
  boardFrom(from: 'foot' | 'car'): boolean;
}

declare module '../../game/features' {
  interface FeatureMap {
    halcyon: HalcyonApi;
  }
}

class HalcyonFeature implements FeatureSystem, HalcyonApi {
  readonly name = NAME;
  readonly sys: HalcyonSystem;

  constructor(private ctx: GameContext) {
    this.sys = new HalcyonSystem(ctx);
    ctx.features.halcyon = this;
  }

  init(): void {
    this.sys.init();
    // the kit builds behind the loading bar / in a background slice (≈ 30 ms of merges)
    this.ctx.tasks.enqueue(NAME, () => {
      this.sys.kit();
      return true;
    });
  }

  fixedUpdate(dt: number): void {
    this.sys.fixedUpdate(dt);
  }

  postStep(): void {
    this.sys.postStep();
  }

  update(dt: number, alpha: number): void {
    this.sys.update(dt, alpha);
    this.doomStep();
  }

  /** A doomed Halcyon over its target: abandon ship (the fall steers onto it). */
  private doomStep(): void {
    const o = this.ctx.origin.offset;
    for (const S of this.sys.ships) {
      if (!S.doom || S.falling || S.split || S.abandoning) continue;
      const d = len2(S.root.position.x + o.x - S.doom.ax, S.root.position.z + o.z - S.doom.az);
      if (d < 900) S.abandon('doom');
    }
  }

  spawn(pose?: { pos: THREE.Vector3; yaw: number } | null, opts?: { hostile?: boolean }): number {
    const cam = this.ctx.engine.camera;
    const p = pose?.pos.clone() ?? cam.position.clone().add(new THREE.Vector3(0, 0, -1).applyQuaternion(cam.quaternion).setY(0).normalize().multiplyScalar(1600));
    if (!pose) p.y = skyGround(this.ctx, p.x, p.z) + 22 + HCFG.patrolAgl;
    const yaw = pose?.yaw ?? Math.atan2(p.x - cam.position.x, p.z - cam.position.z) + Math.PI / 2;
    return this.sys.spawn(p, yaw, { hostile: opts?.hostile }).id;
  }

  list(): ReturnType<HalcyonApi['list']> {
    const o = this.ctx.origin.offset;
    return this.sys.ships.map((S) => ({ id: S.id, ax: Math.round(S.root.position.x + o.x), az: Math.round(S.root.position.z + o.z), alt: Math.round(S.root.position.y), falling: S.falling, split: S.split, hostile: S.hostile }));
  }

  doom(ax: number, az: number, name = 'there'): string {
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    let S = this.sys.nearest();
    if (S && (S.falling || S.split)) S = null;
    if (S && len2(S.root.position.x + o.x - ax, S.root.position.z + o.z - az) > 9000) S = null;
    if (!S) {
      // a new one 2.6 km out, coming in from the side you look from
      const cam = ctx.engine.camera.position;
      let dx = ax - o.x - cam.x, dz = az - o.z - cam.z;
      const d = Math.max(1, len2(dx, dz));
      dx /= d;
      dz /= d;
      const px = ax - o.x - (dx * 0.5 - dz * 0.86) * 2600, pz = az - o.z - (dz * 0.5 + dx * 0.86) * 2600;
      const g = Math.max(skyGround(ctx, px, pz), naturalHeightAbs(ax, az));
      S = this.sys.spawn(new THREE.Vector3(px, g + 22 + HCFG.patrolAgl, pz), Math.atan2(ax - o.x - px, az - o.z - pz));
    }
    if (S.pilot === 'player') {
      S.doom = { ax, az, name };
      S.abandon('doom');
    } else {
      S.doom = { ax, az, name };
      S.hostile = false;
    }
    if (ctx.game.state !== 'driving') ctx.game.play();
    const d = Math.round(len2(S.root.position.x + o.x - ax, S.root.position.z + o.z - az));
    return `☠ Halcyon #${S.id} doomed over ${name}: ${d} m out, it flies there and its fans fail one by one (the fall steers onto it) · halcyon cut 1..6 to bring it down sooner · halcyon cam shadow`;
  }

  cutPod(id: number, n: number): boolean {
    const S = this.sys.byId(id) ?? this.sys.nearest();
    if (!S || S.split || n < 1 || n > 6) return false;
    S.cutPod(n - 1);
    return true;
  }

  abandon(id: number): boolean {
    const S = this.sys.byId(id) ?? this.sys.nearest();
    if (!S || S.split) return false;
    S.abandon();
    return true;
  }

  deckPose(id: number, out: THREE.Vector3): number | null {
    const S = this.sys.byId(id);
    if (!S || S.split) return null;
    S.toWorld(out.set(0, DECK_Y, 0), out);
    return S.heading;
  }

  catapult(): string {
    return this.sys.catapult();
  }

  boardFrom(from: 'foot' | 'car'): boolean {
    return this.sys.boardFrom(from);
  }

  dispose(): void {
    this.ctx.tasks.cancel(NAME);
    this.sys.dispose();
    if (this.ctx.features.halcyon === this) delete this.ctx.features.halcyon;
  }
}

let feat: HalcyonFeature | null = null;
registerFeature({ name: NAME, ids: ['T7-N02'], slot: 'postVehicle', order: 13, create: (ctx) => (feat = new HalcyonFeature(ctx)) });

// the mode camera + shots run after the rig (postCamera)
registerFeature({
  name: 'halcyoncam',
  slot: 'postCamera',
  order: -2,
  create: (ctx) => ({
    name: 'halcyoncam',
    init() {},
    update() {
      feat?.sys.camera(ctx.engine.realDt);
    },
  }),
});

// ─────────────────────────────── Become / Spawn / Teleport ───────────────────────────────
registerPlayable({
  id: 'halcyon', name: 'Halcyon flying carrier', icon: '🛳', group: 'Other', mode: 'halcyon', feature: NAME, air: true, minAgl: 600, cruise: 60,
  get: () => {
    if (!feat) throw new Error('the halcyon feature is off');
    return feat.sys.playable();
  },
});

function handleOf(S: Halcyon, sys: HalcyonSystem): SpawnHandle {
  const out = new THREE.Vector3();
  return {
    get alive() {
      return !S.dead && sys.ships.includes(S);
    },
    get position() {
      return S.dead ? null : out.copy(S.root.position);
    },
    despawn: () => sys.remove(S),
  };
}

registerSpawnable({
  id: 'halcyon.patrol', name: 'Halcyon flying carrier (AI patrol, 900 m up)', icon: '🛳', group: 'Air', feature: NAME, cost: { bodies: 1, draws: 12 }, footprint: 300,
  spawn(at, ctx): SpawnHandle | null {
    const sys = feat?.sys;
    if (!sys) return null;
    const p = at.position.clone();
    p.y = Math.max(p.y + 300, skyGround(ctx, p.x, p.z) + 22 + HCFG.patrolAgl);
    return handleOf(sys.spawn(p, at.yaw), sys);
  },
});
registerSpawnable({
  id: 'halcyon.doomed', name: 'Halcyon over this spot (doomed: it falls on it)', icon: '☠', group: 'Air', feature: NAME, cost: { bodies: 6, draws: 14 }, footprint: 300,
  spawn(at, ctx): SpawnHandle | null {
    const sys = feat?.sys;
    if (!sys || !feat) return null;
    const o = ctx.origin.offset;
    feat.doom(at.position.x + o.x, at.position.z + o.z, 'this spot');
    const S = sys.ships.find((s) => s.doom && !s.split);
    return S ? handleOf(S, sys) : null;
  },
});

// Teleport ▸ Places ▸ "Halcyon deck": follows the live ship (resolved at use time); you land on the deck, it heaves to
registerPlace((ctx): PlaceDef[] => {
  const sys = feat?.sys;
  if (!sys) return [];
  const o = ctx.origin.offset;
  const out: PlaceDef[] = [];
  for (const S of sys.ships) {
    if (S.split || S.falling) continue;
    const p = S.toWorld(new THREE.Vector3(4, DECK_Y + 2, -60), new THREE.Vector3());
    out.push({
      id: out.length ? `halcyon.deck${S.id}` : 'halcyon.deck', name: out.length ? `Halcyon #${S.id} deck` : 'Halcyon deck', icon: '🛳', category: 'custom', feature: NAME,
      ax: p.x + o.x, az: p.z + o.z, ay: p.y, yaw: S.heading, blurb: 'The flying carrier’s flight deck, 900 m up (it holds station while you are aboard)',
    });
  }
  return out;
});

// `fly viper target halcyon`, `target halcyon`
registerTargetProvider((words, ctx) => {
  if (!words.some((w) => w === 'halcyon' || (w === 'carrier' && words.includes('flying')))) return null;
  if (words.some((w) => w === 'bridge' || w === 'sea' || w === 'anchorage' || w === 'bay')) return null; // the Halcyon Bridge / sea
  const S = feat?.sys.nearest();
  if (!S) return null;
  const o = ctx.origin.offset;
  return { x: S.root.position.x + o.x, z: S.root.position.z + o.z, name: `Halcyon #${S.id}` };
}, NAME);

// ─────────────────────────────── god menu ───────────────────────────────
const run = (c: string) => feat?.sys.ctx.commands.run(c);
registerGodItem({ id: 'halcyon.spawn', tab: 'world', section: 'Halcyon', label: 'Halcyon over here (AI patrol)', icon: '🛳', feature: NAME, kind: 'button', onPress: () => run('halcyon spawn here'), command: 'halcyon spawn here' });
registerGodItem({ id: 'halcyon.hostileSpawn', tab: 'world', section: 'Halcyon', label: 'Halcyon over here, HOSTILE (jets + flak)', icon: '🚨', feature: NAME, kind: 'button', onPress: () => run('halcyon spawn here hostile'), command: 'halcyon spawn here hostile' });
registerGodItem({ id: 'halcyon.patrol', tab: 'world', section: 'Halcyon', label: 'Halcyon patrols the sky', icon: '🛳', feature: NAME, kind: 'toggle', get: () => HCFG.patrol, set: (v) => (HCFG.patrol = !!v), command: 'halcyon patrol on|off' });
registerGodItem({ id: 'halcyon.land', tab: 'world', section: 'Halcyon', label: 'Me: in a Viper on its deck', icon: '🛬', feature: NAME, kind: 'button', onPress: () => run('halcyon spawn here; plane viper; wait 1; halcyon land'), command: 'halcyon spawn here; plane viper; wait 1; halcyon land' });
registerGodItem({ id: 'halcyon.cut', tab: 'chaos', section: 'Halcyon', label: 'Halcyon: cut a fan pod', icon: '✂️', feature: NAME, kind: 'button', onPress: () => run('halcyon cut next'), command: 'halcyon cut next' });
registerGodItem({ id: 'halcyon.abandon', tab: 'chaos', section: 'Halcyon', label: 'Halcyon: ABANDON SHIP', icon: '💥', feature: NAME, kind: 'button', hold: 1, onPress: () => run('halcyon abandon'), command: 'halcyon abandon' });
registerGodItem({ id: 'halcyon.doom', tab: 'chaos', section: 'Halcyon', label: 'Bring the Halcyon down here', icon: '☠', feature: NAME, kind: 'button', hold: 1, onPress: () => run('halcyon doom here'), command: 'halcyon doom here' });

// ─────────────────────────────── video maker ───────────────────────────────
function placeWords(words: string[], ctx: GameContext): { ax: number; az: number; name: string } | null {
  const w = words.filter((x) => x !== 'hostile');
  const o = ctx.origin.offset;
  if (!w.length || w[0] === 'here' || w[0] === 'me') {
    const f = ctx.control.active?.focus ?? ctx.engine.camera.position;
    return { ax: f.x + o.x, az: f.z + o.z, name: 'here' };
  }
  const t = ctx.commands.findTarget(w);
  return t ? { ax: t.x, az: t.z, name: t.name } : null;
}

registerAgentCommand(
  'halcyon',
  (a, _raw, ctx) => {
    const F = feat;
    if (!F) return 'error: the halcyon feature is off';
    const sys = F.sys;
    const w = a[0] ?? 'info';
    const rest = a.slice(1);
    const S0 = () => sys.nearest();
    if (w === 'info') return sys.info();
    if (w === 'spawn') {
      if (ctx.game.state !== 'driving') ctx.game.play();
      const hostile = rest.includes('hostile');
      const pw = rest.filter((x) => x !== 'hostile');
      if (!pw.length || pw[0] === 'here') {
        // 1.3 km ahead of you, flying your way, 900 m up (or 250 m over you in the air)
        const h = ctx.control.handoff();
        const fx = Math.sin(h.yaw), fz = Math.cos(h.yaw);
        const p = new THREE.Vector3(h.position.x + fx * 1300, 0, h.position.z + fz * 1300);
        p.y = Math.max(skyGround(ctx, p.x, p.z) + 22 + HCFG.patrolAgl, h.position.y + 250);
        const S = sys.spawn(p, h.yaw, { hostile });
        return `🛳 Halcyon #${S.id} 1.3 km ahead, ${Math.round(p.y - skyGround(ctx, p.x, p.z))} m up${hostile ? ', HOSTILE (jets scramble, flak within 2.5 km)' : ''} · halcyon land (in a plane) · halcyon become · halcyon info`;
      }
      const t = placeWords(pw, ctx);
      if (!t) return `error: no place "${pw.join(' ')}" (places lists them)`;
      const o = ctx.origin.offset;
      const p = new THREE.Vector3(t.ax - o.x, 0, t.az - o.z);
      p.y = Math.max(0, naturalHeightAbs(t.ax, t.az)) + 22 + HCFG.patrolAgl;
      const S = sys.spawn(p, Math.random() * Math.PI * 2, { hostile });
      return `🛳 Halcyon #${S.id} over ${t.name}${hostile ? ' (hostile)' : ''}`;
    }
    if (w === 'become' || w === 'fly') {
      if (ctx.game.state !== 'driving') ctx.game.play();
      void ctx.control.become('halcyon', { agl: HCFG.patrolAgl });
      return '🛳 you fly the Halcyon · W/S nose + speed · A/D turn · Space/Ctrl climb/descend · Shift fans 120 % · G scramble · H horn · 1-4 T V cut pods · X abandon ship';
    }
    if (w === 'cut') {
      const S = S0();
      if (!S || S.split) return 'error: no Halcyon (halcyon spawn here)';
      const k = rest[0] ?? 'next';
      if (k === 'all') {
        for (let i = 0; i < 6; i++) S.cutPod(i);
        return '✂️ every pod cut: it falls';
      }
      let n = parseInt(k, 10);
      if (!(n >= 1 && n <= 6)) n = S.pods.findIndex((p) => !p.lost && !p.burning) + 1;
      if (n < 1) n = S.pods.findIndex((p) => !p.lost) + 1;
      if (n < 1) return 'error: every pod is gone';
      const was = S.pods[n - 1].burning;
      S.cutPod(n - 1);
      return `✂️ pod ${n} ${was ? 'torn off its strut' : 'cut: on fire, fans spooling down'} · ${S.deadCount()} of 6 dead${S.falling ? ' · FALLING' : S.deadCount() >= 2 ? ' · one more and it falls' : ''}`;
    }
    if (w === 'abandon') {
      const S = S0();
      if (!S || S.split) return 'error: no Halcyon';
      S.abandon();
      return '💥 abandon ship: every jet and heli launches, the fans fail one by one over 20 s';
    }
    if (w === 'doom') {
      const t = placeWords(rest, ctx);
      if (!t) return `error: no place "${rest.join(' ')}"`;
      return F.doom(t.ax, t.az, t.name);
    }
    if (w === 'land') return sys.land();
    if (w === 'launch' || w === 'catapult') return sys.catapult() || 'error: stand on a Halcyon deck (or land on it) first';
    if (w === 'cam') {
      const k = (rest[0] ?? 'shadow') as ShotKind | 'off';
      if (k === 'off') {
        sys.cam.end();
        return 'camera back';
      }
      const S = S0() ?? sys.ships[sys.ships.length - 1];
      if (!S) return 'error: no Halcyon';
      if (!['shadow', 'wide', 'deck', 'chase'].includes(k)) return 'error: halcyon cam shadow|wide|deck|chase|off';
      sys.cam.take(k as ShotKind, S, parseFloat(rest[1] ?? '') || 30);
      return `🎥 ${k} shot of Halcyon #${S.id}`;
    }
    if (w === 'escort' || w === 'board' || w === 'jump') return sys.jumpToEscort();
    if (w === 'hostile') {
      const S = S0();
      if (!S) return 'error: no Halcyon';
      sys.setHostile(S);
      return '🚨 hostile: it turns broadside, scrambles 2 jets every 30 s, flak opens within 2.5 km';
    }
    if (w === 'scramble') {
      const S = S0();
      if (!S) return 'error: no Halcyon';
      const n = Math.max(1, Math.min(8, parseInt(rest[0] ?? '2', 10) || 2));
      let k = 0;
      for (let i = 0; i < n; i++) if (sys.launchEscort(S) >= 0) k++;
      return `✈ ${k} jet${k === 1 ? '' : 's'} launched (${S.deck.jetsLeft} left)`;
    }
    if (w === 'horn') {
      const S = S0();
      if (!S) return 'error: no Halcyon';
      sys.sound.horn(S.root.position);
      sys.horn(S);
      return '📯 fog horn';
    }
    if (w === 'repair') {
      const S = S0();
      if (!S || S.split) return 'error: no intact Halcyon';
      S.repair();
      return '🔧 repaired';
    }
    if (w === 'patrol') {
      HCFG.patrol = rest[0] !== 'off';
      return `Halcyon patrol ${HCFG.patrol ? 'on' : 'off'}`;
    }
    if (w === 'clear') {
      sys.clear(true);
      return 'Halcyons (not yours) + wrecks removed';
    }
    return 'error: halcyon spawn [here|<place>] [hostile] · become · land · launch · cut <1-6|next|all> · abandon · doom <place|here> · cam shadow|wide|deck|chase|off · hostile · scramble [n] · escort · horn · repair · patrol on|off · clear · info';
  },
  'halcyon spawn [here|<place>] [hostile] (a 430 m flying carrier on 12 fans, 900 m up) · halcyon become (fly it: W/S nose, A/D turn, Space/Ctrl climb, G scramble, H horn, 1-4 T V cut pods, X abandon) · halcyon land (your plane stands on its deck; full throttle or `catapult` = launch off the bow) · halcyon cut <1-6|next|all> (first cut = fire + fans spool down, second = the pod tears off; 3 dead = it falls) · halcyon abandon (every aircraft launches, fans fail one by one) · halcyon doom <place|here> (it flies there and comes down on it: five burning sections plough through) · halcyon cam shadow|wide|deck|chase|off · halcyon hostile · halcyon scramble [n] · halcyon escort (into the cockpit of the nearest Halcyon jet in the air: abandon ship, then film the fall from an escort) · halcyon horn · halcyon repair · halcyon info',
  { feature: NAME },
);

registerAgentState(NAME, (ctx) => {
  const sys = feat?.sys;
  if (!sys) return null;
  const S = sys.nearest() ?? sys.ships[sys.ships.length - 1] ?? null;
  const o = ctx.origin.offset;
  return {
    ships: sys.ships.length,
    id: S?.id ?? null,
    ax: S ? Math.round(S.root.position.x + o.x) : null,
    az: S ? Math.round(S.root.position.z + o.z) : null,
    alt: S ? Math.round(S.root.position.y) : null,
    agl: S ? Math.round(S.agl) : null,
    speed: S ? Math.round(S.speed) : null,
    tilt: S ? Math.round(S.tilt) : null,
    pods: S ? S.pods.map((p) => (p.lost ? -1 : Math.round(p.hp))) : [],
    burning: S ? S.pods.filter((p) => p.burning && !p.lost).length : 0,
    lift: S ? Math.round(S.liftFrac * 100) / 100 : null,
    falling: !!S?.falling,
    split: !!S?.split,
    hostile: !!S?.hostile,
    flying: !!sys.player,
    real: !!S?.real,
    jetsLeft: S ? S.deck.jetsLeft : 0,
    deck: S ? { ...S.deck.stats, tilt: Math.round(S.deck.tilt) } : null,
    fighters: { live: sys.fighters.live, ...sys.fighters.stats },
    pilot: { onDeck: !!sys.pilot.ride, phase: sys.pilot.ride?.phase ?? null, ...sys.pilot.stats },
    sections: sys.pieces.sections.length,
    moving: sys.pieces.moving,
    fall: sys.pieces.stats,
    ...sys.stats,
  };
});

registerCodex({
  id: 'T7-N02', title: 'Halcyon', category: 'Air', feature: NAME,
  pitch: 'A 430 m aircraft carrier that flies on twelve fans. Land on it, launch from it, or bring it down on a city.',
  controls: {
    pc: 'As a place: land any plane on its deck (the wire catches you, it heaves to), F on the deck = walk, F next to a parked jet = taxi to the bow catapult, full throttle / `catapult` = launch. Shoot its fan pods (seekers lock on them): it turns broadside, scrambles jets and opens flak. In a jet, L (look at it: the diamond sits on a pod) = SHOOT DOWN: the autopilot slots you behind the stern, outboard of its first healthy pod, then it is yours with the pod locked. Become ▸ Other ▸ Halcyon: W/S nose (and speed), A/D turn, Space / Ctrl climb / descend, Shift fans to 120 %, mouse looks, C chase / bridge / deck / belly, G scramble a jet, H fog horn, 1 2 3 4 T V cut fan pod 1–6, X abandon ship, J / I flak wall / deck missile battery (X01).',
    pad: 'Left stick nose / turn, right stick look, UP / DOWN climb / descend, BOOST fans 120 %, FIRE / ALT / WHEEL weapons, SPECIAL1 scramble, SPECIAL2 horn, hold SPECIAL3 1 s = abandon ship, CAM views.',
    phone: 'Move stick + drag to look, ▲ CLIMB, ▼ DESCEND, ✈ SCRAMBLE, 💥 ABANDON (hold), FIRE / ALT / WEAPON as always. Pod cuts: god menu ▸ Chaos ▸ Halcyon.',
  },
  actions: ['halcyon.scramble', 'halcyon.horn', 'halcyon.abandonPad', 'halcyon.cut1', 'halcyon.cut2', 'halcyon.cut3', 'halcyon.cut4', 'halcyon.cut5', 'halcyon.cut6'],
  tryIt: 'halcyon spawn here; wait 2; halcyon doom here; wait 3; halcyon cut 1; wait 4; halcyon cut 2; halcyon cut 3',
});
