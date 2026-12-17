/**
 * B11 · Mirror salt flats (ring 2, due east): the live module of the salt flats (def
 * src/terrain/biomes/defs/b11-saltflats.ts, geometry src/terrain/gen/saltflats.ts, the mirror itself =
 * the terrain shader's 'mirror' ground style in src/terrain/material.ts).
 *  - strip.ts: the Speed Strip (20 km dead straight, 10 lanes, timing gates with flip boards, "STRIP 312 km/h").
 *  - reflect.ts: the planar reflection (clouds, vehicles, fx, towers mirrored under you) while the flats fill the view.
 *  - joust.ts: the mirror joust (a fuel tanker / bus / jumbo coming at you down the strip).
 *  - mirage.ts: the noon mirage city floating on the horizon.
 *  - shatter.ts: blasts crack the crust into hexagon plates.
 */
import * as THREE from 'three';
import { CONFIG } from '../../config';
import { reportError } from '../../core/debugOverlay';
import { len2 } from '../../core/math';
import type { GameContext } from '../../game/contracts';
import { registerFeature, type FeatureSystem } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerPlace, registerTargetProvider } from '../../game/registry';
import { STRIP, saltLevelAt, stripsNear, type Strip } from '../../terrain/gen/saltflats';
import '../../terrain/api';
import { lazyPlaces, type PlaceSteps } from '../structures/lazyPlaces';
import { CFG } from './config';
import { SpeedStrip, clock, distToStrip, gateU, headingOf } from './strip';
import { MirrorReflection } from './reflect';

const NAME = 'saltflats';
const _f = new THREE.Vector3();

declare module '../../core/events' {
  interface GameEvents {
    /** B11: the focus crossed a Speed Strip timing gate (km 0–20 along its direction, speed km/h, ±1 direction). */
    'saltflats.gate': { km: number; kmh: number; dir: number };
  }
}

interface SaltSave {
  stripBest: number;
}

export class SaltFlats implements FeatureSystem {
  readonly name = NAME;
  /** salt-flat weight within 3 km of the camera (0..1), refreshed twice a second */
  weight = 0;
  /** the live module is awake (the flats are near) */
  near = false;
  private weightT = 0;
  strip: SpeedStrip | null = null;
  reflect: MirrorReflection | null = null;
  save: { data: SaltSave; update(fn: (d: SaltSave) => void): void } | null = null;
  private unsub: (() => void)[] = [];

  constructor(readonly ctx: GameContext) {}

  init(): void {
    const ctx = this.ctx;
    try {
      this.save = ctx.save.feature<SaltSave>(NAME, { stripBest: 0 });
    } catch {
      this.save = null;
    }
    const S = (this.strip = new SpeedStrip(ctx));
    S.best = this.save?.data.stripBest ?? 0;
    S.onBest = (t) => this.save?.update((d) => (d.stripBest = t));
    this.reflect = new MirrorReflection(ctx);
    this.unsub.push(ctx.events.on('originShift', () => this.strip?.place()));
  }

  /** ABSOLUTE focus (player / camera). */
  here(out = _f): THREE.Vector3 {
    const ctx = this.ctx;
    const f = ctx.control?.active?.focus ?? ctx.engine.camera.position;
    const o = ctx.origin.offset;
    return out.set(f.x + o.x, f.y, f.z + o.z);
  }

  /** The mirror plane's level under an ABSOLUTE point (m). */
  levelAt(ax: number, az: number): number {
    return saltLevelAt(ax, az, CONFIG.game.seed);
  }

  /** The strip to use from here: the built one, else the nearest within `maxKm`. */
  pickStrip(maxKm = 60): Strip | null {
    const p = this.here();
    const s = this.strip?.strip;
    if (s && distToStrip(s, p.x, p.z) < maxKm * 1000) return s;
    return this.strip?.nearest(p.x, p.z, maxKm * 1000) ?? null;
  }

  /** The nearest strip anywhere (finds the nearest salt-flat site first: slow when cold, commands only). */
  findStrip(): Strip | null {
    const near = this.pickStrip();
    if (near) return near;
    const p = this.here();
    const site = this.ctx.terrain?.findBiome?.('saltflats', p.x, p.z);
    if (!site) return null;
    const list = stripsNear(site.ax, site.az, CONFIG.game.seed, []);
    let best: Strip | null = null;
    let bd = Infinity;
    for (const s of list) {
      const d = len2(s.cx - site.ax, s.cz - site.az);
      if (d < bd) {
        bd = d;
        best = s;
      }
    }
    return best;
  }

  update(dt: number): void {
    const ctx = this.ctx;
    this.weightT -= dt;
    if (this.weightT <= 0) {
      this.weightT = 0.5;
      this.weight = ctx.terrain?.biomeWeightNear?.('saltflats', 3000) ?? 0;
      this.near = this.weight > CFG.nearWeight;
    }
    const S = this.strip;
    if (!S) return;
    const p = this.here();
    S.refresh(dt, this.near, p.x, p.z);
    const speed = ctx.game.mode === 'car' ? Math.abs(ctx.vehicle.state.speed) : 0;
    S.update(dt, p.x, p.z, speed);
    // the mirror's planar reflection (camera-relative: the plane under the camera)
    const cam = ctx.engine.view.camera.position;
    const o = ctx.origin.offset;
    this.reflect?.update(dt, this.weight, this.levelAt(cam.x + o.x, cam.z + o.z));
  }

  uiUpdate(): void {
    const st = this.ctx.game.state;
    if (st !== 'driving' && st !== 'title') this.strip?.hideHud();
  }

  dispose(): void {
    for (const u of this.unsub) u();
    this.unsub.length = 0;
    this.strip?.dispose();
    this.strip = null;
    this.reflect?.dispose();
    this.reflect = null;
  }
}

let sys: SaltFlats | null = null;
let ctxRef: GameContext | null = null;
registerFeature({
  name: NAME,
  ids: ['B11'],
  slot: 'fx',
  create: (ctx) => {
    ctxRef = ctx;
    return (sys = new SaltFlats(ctx));
  },
});

declare module '../../game/features' {
  interface FeatureMap {
    saltflats: SaltFlats;
  }
}

// ─────────────────────────────── commands ───────────────────────────────

const km = (m: number) => (m >= 1000 ? `${(m / 1000).toFixed(1)} km` : `${Math.round(m)} m`);
const compass = (dx: number, dz: number) => ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'][Math.round(headingOf(dx, dz) / 45) % 8];

/** Teleport onto the strip's start approach (as `as` when given / when not driving something on wheels). */
function stripGo(ctx: GameContext, s: Strip, as: string | null, back = 150, then?: () => void): string {
  const tp = ctx.features.teleport;
  if (!tp) return 'error: teleport is off';
  const pose = sys!.strip!.startPose(s, back);
  const mode = ctx.control?.active?.mode ?? ctx.game.mode;
  const become = as ?? (mode === 'car' || mode === 'bike' ? null : 'car');
  return tp.go(
    { id: 'saltflats.strip', name: 'Speed Strip · start gate', icon: '🏁', ax: pose.x, az: pose.z, heading: pose.heading },
    {
      alt: 'ground',
      heading: pose.heading,
      exact: true,
      ...(become ? { as: become } : {}),
      beforeReveal: () => {
        try {
          sys?.strip?.build(s);
          then?.();
        } catch (err) {
          reportError('[saltflats] arrival', err);
        }
      },
    },
  );
}

registerAgentCommand(
  'saltflats',
  (_args, _raw, ctx) => {
    const S = sys;
    if (!S) return 'error: the salt flats module is not running';
    const p = S.here();
    const w = ctx.terrain?.biomeWeightNear?.('saltflats', 3000) ?? 0;
    const lv = S.levelAt(p.x, p.z);
    const s = S.pickStrip();
    const st = S.strip;
    return [
      `🪞 salt-flat weight around you ${w.toFixed(2)}${w > 0 ? '' : ' (biome go saltflats: ring 2, due east)'} · mirror level here ${lv.toFixed(2)} m`,
      s ? `Speed Strip ${km(distToStrip(s, p.x, p.z))} ${compass(s.cx - p.x, s.cz - p.z)} · runs ${headingOf(s.ux, s.uz)}° · ${st?.strip?.id === s.id ? 'built' : 'not built yet'}` : 'no Speed Strip within 60 km (strip go finds the nearest)',
      `strip best ${st?.best ? clock(st.best) : '—'} · top speed ${st?.topKmh ?? 0} km/h`,
      'commands: strip go [car|<playable>] · strip info · biome go saltflats',
    ].join('\n');
  },
  'saltflats · the B11 status: salt-flat weight around you, the mirror plane level, the nearest Speed Strip, your best 20 km and top speed',
  { feature: NAME, aliases: ['mirrorflats'] },
);

registerAgentCommand(
  'strip',
  (args, _raw, ctx) => {
    const S = sys;
    if (!S || !S.strip) return 'error: the salt flats module is not running';
    const sub = (args[0] ?? 'go').toLowerCase();
    const s = S.findStrip();
    if (!s) return 'error: no Speed Strip found (the mirror salt flats are ring 2, due east: biome go saltflats)';
    const p = S.here();
    if (sub === 'info' || sub === 'status') {
      const st = S.strip;
      const r = st.run;
      const L = st.last;
      return [
        `🏁 Speed Strip "${s.id}" ${km(distToStrip(s, p.x, p.z))} ${compass(s.cx - p.x, s.cz - p.z)} · 20 km timed + 4 km runoff each end, 10 lanes, runs ${headingOf(s.ux, s.uz)}°${s.ok ? '' : ' (its ends reach the border hills)'}`,
        r ? `run: km ${r.lastKm}, ${clock(r.t)}, last gate ${r.lastKmh} km/h` : 'no run in progress (cross the km 0 gate)',
        L ? `last 20 km: ${clock(L.time)} · avg ${L.avgKmh} km/h` : '',
        `best ${st.best ? clock(st.best) : '—'} · top ${st.topKmh} km/h`,
      ]
        .filter(Boolean)
        .join('\n');
    }
    if (sub === 'go' || sub === 'start') {
      const as = args[1] ? String(args[1]) : null;
      const r = stripGo(ctx, s, as);
      return r.startsWith('error') ? r : `${r}\n🏁 at the Speed Strip's start gate, facing down 20 km of mirror · turbo on; gas · the boards flip to your speed at every km`;
    }
    return 'usage: strip [go [car|<playable>]|info]';
  },
  'strip [go [car|<playable>]|info] · the B11 Speed Strip on the mirror salt flats: go = teleport 150 m before the start gate (km 0) in the middle lane, facing down 20 km of dead-straight ten-lane strip (a car unless you name a playable: strip go truck.semi); every km a gantry\'s split-flap board flips to your speed and the HUD reads "🏁 STRIP · KM 7 · 312 km/h"; the 20 km run is timed (best saved) · info = where it is, the run, your best',
  { feature: NAME },
);

// ─────────────────────────────── state ───────────────────────────────

registerAgentState(NAME, (ctx) => {
  const S = sys;
  if (!S) return { on: false };
  const p = S.here();
  const st = S.strip;
  const s = st?.strip ?? null;
  const r = st?.run ?? null;
  return {
    near: S.near,
    weight: Math.round((ctx.terrain?.biomeWeightNear?.('saltflats', 3000) ?? 0) * 100) / 100,
    level: Math.round(S.levelAt(p.x, p.z) * 100) / 100,
    reflection: S.reflect ? { on: S.reflect.active, calls: S.reflect.calls, ms: Math.round(S.reflect.ms * 100) / 100 } : null,
    strip: s
      ? {
          id: s.id,
          distM: Math.round(distToStrip(s, p.x, p.z)),
          heading: headingOf(s.ux, s.uz),
          run: r ? { km: r.lastKm, kmh: r.lastKmh, t: Math.round(r.t * 10) / 10, dir: r.dir } : null,
          last: st?.last ?? null,
          best: st?.best ? Math.round(st.best * 10) / 10 : null,
          topKmh: st?.topKmh ?? 0,
        }
      : null,
  };
});

// ─────────────────────────────── places / targets ───────────────────────────────

function* stripPlaceSteps(ctx: GameContext, ax: number, az: number): PlaceSteps {
  const S = sys;
  if (!S || !S.strip) return [];
  let s = S.strip.nearest(ax, az, 60000);
  if (!s) {
    yield;
    const site = ctx.terrain?.findBiome?.('saltflats', ax, az);
    if (!site) return [];
    yield;
    const list = stripsNear(site.ax, site.az, CONFIG.game.seed, []);
    let bd = Infinity;
    for (const c of list) {
      const d = len2(c.cx - site.ax, c.cz - site.az);
      if (d < bd) {
        bd = d;
        s = c;
      }
    }
  }
  if (!s) return [];
  const pose = S.strip.startPose(s);
  return [
    {
      id: 'saltflats.strip',
      name: 'Speed Strip (start gate)',
      icon: '🏁',
      category: 'biome',
      feature: NAME,
      ax: pose.x,
      az: pose.z,
      ring: 2,
      blurb: '20 km of dead-straight ten-lane strip on the mirror salt flats: timing gates every km (strip go)',
      arrive: { agl: 2, heading: pose.heading },
    },
  ];
}
registerPlace(lazyPlaces({ feature: NAME, reuse: 20000, ready: (ctx) => !!sys?.strip && !!ctx.terrain?.findBiome, steps: stripPlaceSteps }));

registerTargetProvider((words) => {
  const S = sys;
  if (!S) return null;
  const w0 = words[0] ?? '';
  if (w0 === 'strip' || w0 === 'speedstrip' || (w0 === 'speed' && words[1] === 'strip')) {
    const s = S.pickStrip();
    if (!s) return null;
    const u = gateU(10);
    return { x: s.cx + s.ux * u, z: s.cz + s.uz * u, name: 'the Speed Strip (km 10)' };
  }
  return null;
}, NAME);

// ─────────────────────────────── God → World → Salt flats ───────────────────────────────

for (const it of [
  { id: 'strip', label: 'Speed Strip: start gate', icon: '🏁', cmd: 'strip go' },
  { id: 'flats', label: 'Mirror salt flats', icon: '🪞', cmd: 'biome go saltflats' },
]) {
  registerGodItem({
    id: `saltflats.${it.id}`,
    tab: 'world',
    section: 'Salt flats',
    label: it.label,
    icon: it.icon,
    feature: NAME,
    kind: 'button',
    command: it.cmd,
    onPress: () => {
      const ctx = ctxRef;
      if (!ctx) return;
      const out = ctx.commands.exec(it.cmd);
      ctx.events.emit('toast', { text: out.split('\n').pop()!.slice(0, 120), ms: 2600 });
    },
  });
}

registerCodex({
  id: 'B11',
  title: 'Mirror salt flats',
  pitch: `Drive on the sky: 20 km of mirror and a ten-lane strip for head-ons. Due east in the uncanny ring the world goes blank and perfect: a white salt plain flat to the centimetre under a film of water that mirrors the whole sky — you drive on clouds, through pink at sunset, inside a sphere of stars at night. The Speed Strip runs ${(2 * STRIP.timedHalf) / 1000} km dead straight (+4 km runoff each end): every km a gantry's split-flap board flips to your speed, the 20 km run is timed. Pastel evaporation ponds and white salt piles at the edges, lonely signal towers blinking red.`,
  category: 'Biomes',
  feature: NAME,
  controls: {
    pc: 'No new keys: Tab → Teleport → Places → Speed Strip (start gate), or Biomes → Mirror salt flats. Tab → World → Salt flats. Turbo (Shift) down the strip: the boards flip to your speed.',
    pad: 'No new buttons: GOD → Teleport → Places → Speed Strip, or GOD → World → Salt flats.',
    phone: 'No new buttons: ☰ GOD → Teleport → Places → Speed Strip, or ☰ GOD → World → Salt flats.',
  },
  tryIt: 'time 18:45; weather clear; strip go; turbo on; gas',
});
