import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registerFeature, type FeatureSystem } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerSpawnable, type SpawnHandle } from '../../game/registry';
import { playerPose } from '../../game/coreCommands';
import { G, groups } from '../../core/Physics';
import { NAMED, PALETTE_IDS, PALETTE_NAMES, RAINBOW, type PaletteId } from '../../fx/paint/palettes';
import { PaintMode } from './PaintMode';
import { PAINT_HOOK } from '../../fx/paint/hook';
import { TECH } from './config';
import { reportError } from '../../core/debugOverlay';
import { Extras } from './Extras';
import { PosterPass, type PosterMode } from './Poster';

/**
 * T8-N05 · Technicolor (feature 'technicolor', slot fx): Paint mode (every blast paints the world; the paint layer is
 * `ctx.fx.paint`, src/fx/paint), five palettes, the wash, the rainbow nuke, paint weapons, powder, the colour festival
 * and powder balloons (Extras). `ctx.features.technicolor` = TechnicolorApi.
 */
const NAME = 'technicolor';

export interface TechnicolorApi {
  readonly on: boolean;
  readonly palette: PaletteId;
  setOn(on: boolean): void;
  setPalette(p: string): boolean;
  /** A colour of the active palette. */
  pick(): number;
  /** Paint a blast-style splat at a LOCAL point (works with paint mode off). */
  splat(x: number, y: number, z: number, r: number, color?: number): void;
  wash(): void;
  rainbowNuke(x: number, y: number, z: number, plume?: boolean): void;
  /** T8-N05-b: the "Paint" print look (posterize + ink outline): 'photo' = only in photo mode (F2 chip), 'on' = always. */
  readonly posterMode: PosterMode;
  setPoster(m: PosterMode): void;
}

declare module '../../game/features' {
  interface FeatureMap {
    technicolor: TechnicolorApi;
  }
}

interface Saved {
  on: boolean;
  palette: PaletteId;
}

const _c = new THREE.Vector3();
const _d = new THREE.Vector3();
const _o = new THREE.Vector3();

export class TechnicolorSystem implements FeatureSystem, TechnicolorApi {
  readonly name = NAME;
  readonly mode: PaintMode;
  readonly extras: Extras;
  readonly poster: PosterPass;
  private save: { data: Saved; update(fn: (d: Saved) => void): void } | null = null;
  /** Rainbow nuke ring painting in progress (sliced). */
  private nuke: { x: number; y: number; z: number; ring: number; k: number; n: number; r: number; R: number } | null = null;

  constructor(private ctx: GameContext) {
    this.mode = new PaintMode(ctx);
    this.extras = new Extras(ctx, this);
    this.poster = new PosterPass(ctx);
    this.mode.onNuke = (x, y, z) => this.rainbowNuke(x, y, z, false);
    PAINT_HOOK.pick = () => this.mode.pick();
    // phone: near a festival on foot, a 🎨 THROW chip (no new key: the master map is full)
    this.ctx.ui.addButton({
      id: 'technicolor.throw', slot: 'chip', label: 'THROW', icon: '🎨', modes: ['foot'], touchOnly: true, priority: 2,
      visible: () => this.extras.festivals.length > 0 && !!this.extras.nearestFestival(playerPose(this.ctx).position, 150),
      onPress: () => void this.extras.throwPowder(),
    });
  }

  init(): void {
    this.save = this.ctx.save.feature<Saved>(NAME, { on: false, palette: 'pastel' });
    this.mode.on = !!this.save.data.on;
    this.mode.setPalette(this.save.data.palette ?? 'pastel');
    this.mode.init();
    this.extras.init();
    try {
      this.poster.install();
    } catch (err) {
      reportError('[technicolor] poster install failed', err);
    }
    this.ctx.events.on('originShift', (e) => {
      if (!this.nuke) return;
      this.nuke.x -= e.delta.x;
      this.nuke.z -= e.delta.z;
    });
  }

  get on(): boolean {
    return this.mode.on;
  }

  get palette(): PaletteId {
    return this.mode.palette;
  }

  setOn(on: boolean): void {
    this.mode.on = on;
    PAINT_HOOK.on = on;
    this.save?.update((d) => (d.on = on));
    this.ctx.events.emit('toast', { text: on ? `🎨 Paint mode ON (${PALETTE_NAMES[this.mode.palette]}): every blast paints the world` : '🎨 Paint mode off (the paint stays)' });
  }

  setPalette(p: string): boolean {
    if (!this.mode.setPalette(p)) return false;
    this.save?.update((d) => (d.palette = this.mode.palette));
    return true;
  }

  pick(): number {
    return this.mode.pick();
  }

  get posterMode(): PosterMode {
    return this.poster.mode;
  }

  setPoster(m: PosterMode): void {
    this.poster.mode = m === 'on' || m === 'photo' ? m : 'off';
  }

  splat(x: number, y: number, z: number, r: number, color?: number): void {
    this.mode.splatAt(x, y, z, r, color ?? this.mode.pick());
  }

  wash(): void {
    this.ctx.fx.paint?.wash();
    this.extras.wash();
    this.ctx.events.emit('toast', { text: '🌊 Washing the world…' });
  }

  /** The rainbow nuke: 7 concentric ring splats (red outside → violet at ground zero), painted over ~1.5 s. */
  rainbowNuke(x: number, y: number, z: number, plume = true): void {
    const N = TECH.nuke;
    this.nuke = { x, y, z, ring: 0, k: 0, n: 0, r: 0, R: 0 };
    this.startRing();
    this.ctx.fx.paint?.people(x, y, z, N.outer, RAINBOW[3]);
    this.extras.rainbowMushroom(x, y, z, plume);
  }

  private startRing(): void {
    const nk = this.nuke;
    if (!nk) return;
    const N = TECH.nuke;
    const rings = Math.max(2, N.rings);
    // outside first (drawn first = under the inner ones)
    const f = 1 - nk.ring / (rings - 1);
    nk.R = N.inner + (N.outer - N.inner) * f;
    nk.r = ((N.outer - N.inner) / (rings - 1)) * 0.75;
    nk.n = THREE.MathUtils.clamp(Math.round((2 * Math.PI * nk.R) / (nk.r * 1.15)), 10, 64);
    nk.k = 0;
  }

  private stepNuke(): void {
    const nk = this.nuke;
    const L = this.ctx.fx.paint;
    if (!nk || !L) return;
    const rings = Math.max(2, TECH.nuke.rings);
    let budget = 24;
    while (budget-- > 0 && this.nuke) {
      if (nk.k >= nk.n) {
        nk.ring++;
        if (nk.ring >= rings) {
          // ground zero: a violet bloom
          L.ground(nk.x, nk.y + 50, nk.z, TECH.nuke.inner * 0.9, RAINBOW[RAINBOW.length - 1], 1, 'ring', false);
          this.nuke = null;
          return;
        }
        this.startRing();
        continue;
      }
      const a = (nk.k / nk.n) * Math.PI * 2 + nk.ring * 0.37;
      const col = RAINBOW[Math.min(RAINBOW.length - 1, Math.round((nk.ring / (rings - 1)) * (RAINBOW.length - 1)))];
      const px = nk.x + Math.cos(a) * nk.R, pz = nk.z + Math.sin(a) * nk.R;
      L.ground(px, nk.y + 400, pz, nk.r, col, this.mode.palette === 'uv' ? 1 : 0, 'ring', false);
      nk.k++;
    }
  }

  update(dt: number, alpha = 1): void {
    PAINT_HOOK.on = this.mode.on;
    this.mode.update(dt);
    this.mode.traffic.update(alpha);
    if (this.nuke) this.stepNuke();
    this.extras.update(dt);
  }

  uiUpdate(realDt: number): void {
    this.extras.uiUpdate(realDt);
  }

  dispose(): void {
    PAINT_HOOK.on = false;
    this.mode.dispose();
    this.extras.dispose();
    this.poster.dispose();
  }
}

let sys: TechnicolorSystem | null = null;
let liveCtx: GameContext | null = null;
registerFeature({
  name: NAME, ids: [], slot: 'fx',
  create: (ctx) => {
    liveCtx = ctx;
    sys = new TechnicolorSystem(ctx);
    ctx.features.technicolor = sys;
    return sys;
  },
});

// ── where "here" is: the crosshair (camera ray onto the world), else 25 m ahead of you ──
export function crosshairPoint(ctx: GameContext, out: THREE.Vector3, max = 600): boolean {
  const cam = ctx.engine.camera;
  _o.copy(cam.position);
  cam.getWorldDirection(_d);
  const hit = ctx.physics.raycast(_o, _d, max, groups(G.ALL, G.WORLD));
  if (hit) {
    out.copy(_o).addScaledVector(_d, hit.toi);
    return true;
  }
  // march onto the ground
  for (let t = 4; t < max; t *= 1.25) {
    _c.copy(_o).addScaledVector(_d, t);
    const gy = ctx.world.groundHeightAt(_c.x, _c.z);
    if (_c.y <= gy) {
      out.set(_c.x, gy, _c.z);
      return true;
    }
  }
  const me = playerPose(ctx);
  out.copy(me.position).addScaledVector(me.forward, 25);
  out.y = ctx.world.groundHeightAt(out.x, out.z);
  return false;
}

function parseColor(w: string | undefined): number | null {
  if (!w) return null;
  const k = w.toLowerCase().replace('#', '');
  if (NAMED[k] !== undefined) return NAMED[k];
  if (/^[0-9a-f]{6}$/.test(k)) return parseInt(k, 16);
  return null;
}

const DOC =
  'paint on|off · paint palette <pastel|uv|primary|ink|random> · paint here [radius] [colour] (a splat at the crosshair; colours: ' +
  'red coral orange yellow green mint aqua blue sky lilac violet pink white black or a hex) · paint wash (a rain wave clears it all) · ' +
  'paint clear · paint nuke [here] (the rainbow rings without the bomb) · paint poster on|off|photo (the printed-poster look: ' +
  'posterize + halftone + ink outlines; photo = only in the F2 photo mode, its panel has the 🎨 Paint chip) · paint stats';

const _p = new THREE.Vector3();

function command(args: string[], _raw: string, ctx: GameContext): string {
  const s = sys;
  const L = ctx.fx.paint;
  if (!s || !L) return 'error: the paint layer is not ready';
  const w = args.map((a) => a.toLowerCase());
  if (!w.length) return `${DOC}\nnow: ${s.on ? 'ON' : 'off'}, palette ${s.palette}, ${L.live}/${L.capacity} splats`;
  switch (w[0]) {
    case 'on':
    case 'off':
      s.setOn(w[0] === 'on');
      return `paint mode ${w[0]} (palette ${s.palette})`;
    case 'toggle':
      s.setOn(!s.on);
      return `paint mode ${s.on ? 'on' : 'off'}`;
    case 'palette': {
      const p = w[1] === 'neon' ? 'uv' : w[1] === 'mono' || w[1] === 'monochrome' ? 'ink' : w[1];
      if (!p || !s.setPalette(p)) return `error: paint palette ${PALETTE_IDS.join('|')}`;
      return `palette ${PALETTE_NAMES[s.palette]}${s.palette === 'uv' ? ' (glows at night: try `night`)' : ''}`;
    }
    case 'here':
    case 'at': {
      const num = parseFloat(w[1] ?? '');
      const r = Number.isFinite(num) ? THREE.MathUtils.clamp(num, 0.5, 400) : 14;
      const col = parseColor(Number.isFinite(num) ? w[2] : w[1]) ?? s.pick();
      const hit = crosshairPoint(ctx, _p);
      s.splat(_p.x, _p.y + 0.5, _p.z, r, col);
      return `paint r ${Math.round(r)} m #${col.toString(16).padStart(6, '0')} ${hit ? 'at the crosshair' : '25 m ahead'}`;
    }
    case 'wash':
      s.wash();
      return `washing ${L.live} splats away (a wave from the camera outward, ~4 s)`;
    case 'clear':
      L.clear();
      return 'paint cleared';
    case 'nuke': {
      const me = playerPose(ctx);
      if (w[1] === 'here') _p.copy(me.position);
      else _p.copy(me.position).addScaledVector(me.forward, 600);
      _p.y = ctx.world.groundHeightAt(_p.x, _p.z);
      s.rainbowNuke(_p.x, _p.y, _p.z);
      return 'rainbow rings painting (400 m → 3 km), banded mushroom, coloured fallout';
    }
    case 'poster':
    case 'print': {
      const a = w[1];
      const m: PosterMode | null = !a ? (s.posterMode === 'off' ? 'on' : 'off') : a === 'on' || a === 'off' || a === 'photo' ? a : null;
      if (!m) return 'error: paint poster on|off|photo';
      s.setPoster(m);
      return m === 'off' ? 'poster print look off' : `poster print look ${m === 'on' ? 'on' : 'on in photo mode (F2)'}: posterized colour, halftone shadows, ink outlines`;
    }
    case 'stats':
      return JSON.stringify(state(ctx));
  }
  return DOC;
}

function state(ctx: GameContext): Record<string, unknown> {
  const L = ctx.fx.paint;
  return {
    on: sys?.on ?? false, palette: sys?.palette ?? 'pastel', splats: L?.live ?? 0, cap: L?.capacity ?? 0,
    painted: sys?.mode.painted ?? 0, total: L?.splats ?? 0, washing: L?.washing ?? false, ...sys?.extras.state(),
    poster: sys?.posterMode ?? 'off', trafficSplats: sys?.mode.traffic.count ?? 0, trafficPainted: sys?.mode.traffic.painted ?? 0,
  };
}

registerAgentCommand('paint', command, DOC, { feature: NAME });

const FEST_DOC =
  'festival [here | <place>] · a colour festival (stage, balloon arch, speaker stacks, 4 colour cannons, 1500 dancers, a 124 BPM ' +
  'groove; every 8 bars THE DROP: everyone throws powder, the cannons fire, the ground gets painted) on the flattest ground near the ' +
  'crosshair / the place · festival drop (the drop at the next bar) · festival throw (a powder handful from you) · festival clear';

function festivalCmd(args: string[], _raw: string, ctx: GameContext): string {
  const s = sys;
  if (!s) return 'error: technicolor not ready';
  const w = args.map((a) => a.toLowerCase());
  const me = playerPose(ctx);
  if (w[0] === 'drop') {
    const f = s.extras.nearestFestival(me.position);
    if (!f) return 'error: no festival (festival here)';
    f.queueDrop();
    return 'the drop at the next bar';
  }
  if (w[0] === 'clear') return `${s.extras.clearFestivals()} festival(s) cleared`;
  if (w[0] === 'throw') return s.extras.throwPowder() ? 'powder thrown' : 'error: no festival within 150 m';
  if (w[0] === 'help') return FEST_DOC;
  if (!w.length || w[0] === 'here') crosshairPoint(ctx, _p, 400);
  else {
    const t = ctx.commands.findTarget(w);
    if (!t) return `error: unknown place "${w.join(' ')}"`;
    _p.set(t.x - ctx.origin.offset.x, 0, t.z - ctx.origin.offset.z);
  }
  const f = s.extras.festival(_p);
  if (!f) return 'error: the festival could not be built';
  const d = Math.round(f.center.distanceTo(me.position));
  return `colour festival ${d} m away (the stage faces you; drops every ${TECH.festival.dropBars} bars at ${TECH.festival.bpm} BPM)`;
}
registerAgentCommand('festival', festivalCmd, FEST_DOC, { feature: NAME });

registerAgentCommand('powderballoon', (args, _raw, ctx) => {
  const s = sys;
  if (!s) return 'error: technicolor not ready';
  if ((args[0] ?? '').toLowerCase() === 'clear') {
    s.extras.balloons.clear();
    return 'every powder balloon burst';
  }
  crosshairPoint(ctx, _p, 400);
  s.extras.balloons.spawn(_p);
  return `a 12 m powder balloon at the crosshair (${s.extras.balloons.count} up): shoot it`;
}, 'powderballoon [here | clear] · a 12 m powder balloon bobbing 10 m up at the crosshair: any hit bursts it into a 60 m cloud of colour, a ring of blots, people knocked over', { feature: NAME });

const ONE_SHOT: SpawnHandle = { alive: false, position: null, despawn: () => {} };
registerSpawnable({
  id: 'technicolor.festival', name: 'Colour festival', icon: '🎉', group: 'Spectacle', feature: NAME, footprint: 70,
  cost: { bodies: 0, draws: 6 },
  spawn: (at) => {
    const f = sys?.extras.festival(at.position);
    return f ? { get alive() { return !!f.root.parent; }, get position() { return f.root.parent ? f.center : null; }, despawn: () => { const i = sys?.extras.festivals.indexOf(f) ?? -1; if (i >= 0) { sys!.extras.festivals.splice(i, 1); f.dispose(); } } } : null;
  },
});
registerSpawnable({
  id: 'technicolor.balloon', name: 'Powder balloon', icon: '🎈', group: 'Spectacle', feature: NAME, footprint: 8,
  cost: { bodies: 0, draws: 2 },
  spawn: (at) => (sys?.extras.balloons.spawn(at.position) ? ONE_SHOT : null),
});
registerGodItem({
  id: 'technicolor.festival', tab: 'world', section: 'Paint', label: 'Colour festival at the crosshair', icon: '🎉', feature: NAME, kind: 'button',
  onPress: () => liveCtx?.commands.exec('festival here'), command: 'festival here',
});
registerGodItem({
  id: 'technicolor.drop', tab: 'world', section: 'Paint', label: 'Festival: the drop now', icon: '🔊', feature: NAME, kind: 'button',
  onPress: () => liveCtx?.commands.exec('festival drop'), command: 'festival drop',
});
registerAgentState(NAME, state);

registerGodItem({
  id: 'technicolor.on', tab: 'world', section: 'Paint', label: 'Paint mode (every blast paints the world)', icon: '🎨', feature: NAME, kind: 'toggle',
  get: () => sys?.on ?? false, set: (v) => sys?.setOn(!!v), command: 'paint on',
});
registerGodItem({
  id: 'technicolor.palette', tab: 'world', section: 'Paint', label: 'Palette', icon: '🖌️', feature: NAME, kind: 'choice',
  options: PALETTE_IDS.map((p) => ({ value: p, label: PALETTE_NAMES[p] })),
  get: () => sys?.palette ?? 'pastel', set: (v) => sys?.setPalette(String(v)), command: 'paint palette uv',
});
registerGodItem({
  id: 'technicolor.wash', tab: 'world', section: 'Paint', label: 'Wash the world', icon: '🌊', feature: NAME, kind: 'button',
  onPress: () => sys?.wash(), command: 'paint wash',
});
registerGodItem({
  id: 'technicolor.poster', tab: 'world', section: 'Paint', label: 'Poster print look (posterize + ink outlines)', icon: '🖼️', feature: NAME, kind: 'toggle',
  get: () => sys?.posterMode === 'on', set: (v) => sys?.setPoster(v ? 'on' : 'off'), command: 'paint poster on',
});
registerGodItem({
  id: 'technicolor.here', tab: 'world', section: 'Paint', label: 'Splat at the crosshair', icon: '💥', feature: NAME, kind: 'button',
  onPress: () => liveCtx?.commands.exec('paint here 14'), command: 'paint here 14',
});

registerCodex({
  id: 'fx.festival', title: 'Colour festival', pitch: '1500 dancers throw colour on every drop. Drive a bus through them.', category: 'Spectacle', feature: NAME,
  controls: {
    pc: 'Tab ▸ World ▸ Paint ▸ Colour festival (or Spawn ▸ Spectacle) · the drop every 8 bars · Powder balloon: Spawn ▸ Spectacle, shoot it',
    pad: 'GOD ▸ World ▸ Paint ▸ Colour festival · GOD ▸ Spawn ▸ Spectacle',
    phone: '☰ GOD ▸ World ▸ Paint ▸ Colour festival · on foot nearby: 🎨 THROW chip',
  },
  tryIt: 'night; paint palette uv; festival here; wait 6; festival drop; wait 6',
});

registerCodex({
  id: 'fx.technicolor', title: 'Technicolor', pitch: 'Every explosion paints the world. At night it glows.', category: 'Spectacle', feature: NAME,
  controls: {
    pc: 'Tab ▸ World ▸ Paint: Paint mode, palette (Pastel / Neon UV / Primary / Monochrome ink / Random), Wash the world · weapon wheel (hold Z): Paint bomb, Paint cannon, Powder grenade · Spawn ▸ Spectacle: Colour festival, Powder balloon · F2 photo panel (H): 🎨 Paint chip = poster print look',
    pad: 'GOD ▸ World ▸ Paint (incl. Poster print look) · WHEEL for the paint weapons · GOD ▸ Spawn ▸ Spectacle',
    phone: '☰ GOD ▸ World ▸ Paint · the WEAPON chip cycles to the paint weapons · near a festival on foot: 🎨 THROW chip · photo ⚙ panel: 🎨 Paint chip',
  },
  actions: [],
  tryIt: 'paint on; paint palette uv; night; blast medium ahead 40; wait 1; blast medium ahead 70; wait 1; blast huge ahead 160',
});
