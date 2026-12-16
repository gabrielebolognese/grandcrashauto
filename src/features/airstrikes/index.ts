/**
 * X05 · AIRSTRIKES (T7): point at something and call down the sky.
 *  - The LASER DESIGNATOR (weapon wheel → Tools): hold ALT = the red dot (3 km), [ ] / pad WHEEL tap / phone chip tap =
 *    the strike type, FIRE = call it on the dot (artillery / carpet: hold FIRE and drag your view for the line's heading).
 *  - CRUISE MISSILES (Cruise.ts): 3 in low from 6 km over the lowest ground, terrain-following, pop-up, dive.
 *  - ARTILLERY (Artillery.ts): a ranging round, then 24 shells walking 400 m down a line.
 *  - CARPET (Carpet.ts): a flight of three Hammerheads lays a walking stick of bombs (P06's bomber replaces it).
 *  - The SKY LANCE (SkyLance.ts): an orbital bunker buster, the ground heaves into a 120 m dome, then bursts.
 *  - STRIKE CAM (StrikeCam.ts): each strike's shot (offered to F03's director first); DANGER CLOSE within 60 m of you.
 *  - Map (U02): line + point actions; god menu Chaos → Airstrikes; Spawn → Airstrikes; video maker `strike …`,
 *    `strikecam on|off`, `laser on|off`; `gca.json().features.airstrikes`.
 */
import * as THREE from 'three';
import type { GameContext, HudButtonHandle } from '../../game/contracts';
import { registerFeature, type FeatureSystem } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerSpawnable, type SpawnHandle } from '../../game/registry';
import { registerMapAction, type MapTarget } from '../../ui/map/actions';
import { mapMarkers } from '../../ui/map/live';
import { lineLength, type MapPoint } from '../../ui/map/pick';
import { CONFIG } from '../../config';
import type { Weapons } from '../weapons/Weapons';
import { Artillery, type ArtilleryInfo, type BarrageOpts } from './Artillery';
import { Carpet } from './Carpet';
import { ACFG } from './config';
import { Cruise } from './Cruise';
import { designate, Designator, STRIKE_INFO, STRIKE_KINDS, type Designation, type StrikeKind } from './Designator';
import { SkyLance } from './SkyLance';
import { StrikeSound } from './sound';
import { StrikeCam } from './StrikeCam';
import { DangerFlash, DEG, headingOf, playerAt, surfaceAt, WhiteFlash } from './util';
import { len2 } from '../../core/math';

const NAME = 'airstrikes';

/** Options of a strike on an ABSOLUTE point. */
export interface StrikeOpts {
  ax: number;
  az: number;
  /** LOCAL surface height at the point (roof / ground / water); default: the surface there. */
  y?: number;
  /** Compass heading (deg) of a line strike (artillery / carpet); default: your camera's. */
  heading?: number;
  /** Line length (m), shell / missile count, cruise from 15 km. */
  length?: number;
  count?: number;
  far?: boolean;
  /** On a building / structure (the Sky Lance stops at its bottom). */
  roof?: boolean;
  name?: string;
  /** An SH01 ship (map marker id): cruise missiles chase it. */
  ship?: string | null;
}

/** ctx.features.airstrikes: the strike API (P06 / other lanes call it). */
export interface AirstrikesApi {
  /** Walk a barrage down an ABSOLUTE line. Report ("error: …" on failure). */
  artillery(o: BarrageOpts): string;
  /** Any strike on an ABSOLUTE point. Report text. */
  strike(kind: StrikeKind, o: StrikeOpts): string;
  /** Stop every strike still to come (munitions in the air land). */
  cancel(): number;
  info(): ArtilleryInfo;
  /** STRIKE CAM on / off (saved). */
  camOn: boolean;
}

declare module '../../game/features' {
  interface FeatureMap {
    airstrikes: AirstrikesApi;
  }
}

interface Saved {
  type: number;
  cam: boolean;
}

const _v = new THREE.Vector3();
const _f = new THREE.Vector3();
const _o = new THREE.Vector3();
const _me = new THREE.Vector3();
const _des: Designation = { p: new THREE.Vector3(), n: new THREE.Vector3(0, 1, 0), roof: false };

class AirstrikesFeature implements FeatureSystem, AirstrikesApi {
  readonly name = NAME;
  readonly sound: StrikeSound;
  readonly danger: DangerFlash;
  readonly white: WhiteFlash;
  readonly arty: Artillery;
  readonly cruise: Cruise;
  readonly lance: SkyLance;
  readonly carpet: Carpet;
  readonly cam: StrikeCam;
  readonly designator: Designator;
  private save: { readonly data: Saved; update(fn: (d: Saved) => void): void } | null = null;
  private chip: HudButtonHandle | null = null;
  private offs: (() => void)[] = [];
  /** Calls since boot by kind (agent state). */
  readonly calls: Record<StrikeKind, number> = { cruise: 0, artillery: 0, carpet: 0, lance: 0 };

  constructor(readonly ctx: GameContext) {
    this.sound = new StrikeSound(ctx);
    this.danger = new DangerFlash(ctx);
    this.white = new WhiteFlash();
    this.arty = new Artillery(ctx, this.sound, this.danger);
    this.cruise = new Cruise(ctx, this.sound, this.danger);
    this.lance = new SkyLance(ctx, this.sound, this.danger, this.white);
    this.carpet = new Carpet(ctx, this.sound, this.danger);
    this.cam = new StrikeCam(ctx, { cruise: this.cruise, arty: this.arty, carpet: this.carpet, lance: this.lance });
    this.designator = new Designator(
      ctx,
      {
        call: (kind, at, heading, roof, from) => this.strikeLocal(kind, at, { heading, roof, name: from === 'designator' ? 'the laser dot' : 'the crosshair' }),
        lanceWait: () => this.lance.wait(),
        lineLength: (k) => (k === 'carpet' ? ACFG.carpet.length : ACFG.artillery.length),
      },
      this.sound,
      (i) => this.save?.update((d) => void (d.type = i)),
    );
    // the 🎥 STRIKE CAM chip (top bar) while a strike is on its way: tap = cam on / off
    this.chip = ctx.ui.addButton({
      id: 'airstrikes.cam', slot: 'chip', label: 'STRIKE CAM', icon: '🎥', modes: 'all', priority: 6,
      visible: () => this.busy(), active: () => this.cam.active, onPress: () => this.toggleCam(),
    });
  }

  init(): void {
    const { ctx } = this;
    this.save = ctx.save.feature<Saved>(NAME, { type: 0, cam: true });
    this.designator.type = THREE.MathUtils.clamp(this.save.data.type | 0, 0, STRIKE_KINDS.length - 1);
    ACFG.cam.on = this.save.data.cam !== false;
    this.arty.init();
    this.cruise.init();
    this.lance.init();
    this.carpet.init();
    this.designator.init();
    this.cam.setFlash((s) => this.white.flash(s));
    this.offs.push(
      // Reset (R) ends the camera; strikes in flight continue
      ctx.events.on('carReset', () => {
        this.cam.stop();
        this.designator.clear();
      }),
      ctx.events.on('controlChanged', () => this.designator.clear()),
      // T1 hook (HEALTH-446): the strike camera keeps LOCAL pos / aim / fixed points: shift them with the world
      ctx.events.on('originShift', ({ delta }) => this.cam.shift(delta.x, delta.z)),
    );
  }

  update(dt: number, alpha: number): void {
    this.cam.alpha = alpha;
    this.arty.update(dt);
    this.cruise.update(dt);
    this.lance.update(dt);
    this.carpet.update(dt);
    this.designator.update(dt, this.ctx.engine.realDt);
    this.cam.tick();
  }

  /** After every system's init (X01's models exist now): the cruise missile model, compiled behind the loading bar. */
  warmup(): void {
    this.cruise.warmup();
  }

  dispose(): void {
    for (const o of this.offs) o();
    this.offs.length = 0;
    this.cam.dispose();
    this.designator.dispose();
    this.arty.dispose();
    this.cruise.dispose();
    this.lance.dispose();
    this.carpet.dispose();
    this.sound.dispose();
    this.danger.dispose();
    this.white.dispose();
    this.chip?.remove();
    this.chip = null;
    this.ctx.tasks.cancel(NAME);
  }

  /** Something is on its way (the chip shows). */
  busy(): boolean {
    return this.arty.active > 0 || this.cruise.active > 0 || !!this.lance.cur || this.carpet.active > 0;
  }

  get camOn(): boolean {
    return ACFG.cam.on;
  }

  set camOn(on: boolean) {
    ACFG.cam.on = on;
    this.save?.update((d) => void (d.cam = on));
    if (!on) this.cam.stop();
    else this.filmLatest();
  }

  toggleCam(): void {
    this.camOn = !ACFG.cam.on;
    this.ctx.events.emit('toast', { text: ACFG.cam.on ? '🎥 STRIKE CAM on' : '🎥 STRIKE CAM off · your camera stays yours', ms: 1300 });
  }

  /** Turning the cam on mid-strike films the latest one. */
  private filmLatest(): void {
    if (this.lance.cur) this.cam.lance(this.lance.cur);
    else if (this.cruise.last) this.cam.cruise(this.cruise.last);
    else if (this.carpet.last) this.cam.carpet(this.carpet.last);
    else if (this.arty.last) this.cam.artillery(this.arty.last);
  }

  artillery(o: BarrageOpts): string {
    const r = this.arty.call(o);
    if (!r.startsWith('error')) {
      this.calls.artillery++;
      if (this.arty.last) this.cam.artillery(this.arty.last);
    }
    return r;
  }

  cancel(): number {
    const n = this.arty.cancel() + this.cruise.cancel() + this.carpet.cancel();
    this.cam.stop();
    return n;
  }

  info(): ArtilleryInfo {
    return this.arty.info();
  }

  strike(kind: StrikeKind, o: StrikeOpts): string {
    const off = this.ctx.origin.offset;
    _v.set(o.ax - off.x, 0, o.az - off.z);
    _v.y = Number.isFinite(o.y) ? (o.y as number) : surfaceAt(this.ctx, _v.x, _v.z);
    return this.strikeLocal(kind, _v, o);
  }

  /** A strike on a LOCAL point (y = the surface there). */
  strikeLocal(kind: StrikeKind, at: THREE.Vector3, o: Omit<StrikeOpts, 'ax' | 'az'>): string {
    const { ctx } = this;
    const off = ctx.origin.offset;
    const ax = at.x + off.x, az = at.z + off.z;
    const name = o.name ?? 'the mark';
    const hdg = Number.isFinite(o.heading) ? (o.heading as number) : camHeading(ctx);
    let r: string;
    switch (kind) {
      case 'cruise':
        r = this.cruise.call({ ax, az, ay: at.y, name, count: o.count, far: o.far, follow: o.ship ?? null });
        if (!r.startsWith('error') && this.cruise.last) this.cam.cruise(this.cruise.last);
        break;
      case 'artillery': {
        const len = clampLen(o.length ?? ACFG.artillery.length);
        r = this.arty.call({ points: lineAt({ ax, az }, hdg, len, false), name, count: o.count });
        if (!r.startsWith('error') && this.arty.last) this.cam.artillery(this.arty.last);
        break;
      }
      case 'carpet':
        r = this.carpet.call({ ax, az, hdg, len: o.length, name });
        if (!r.startsWith('error') && this.carpet.last) this.cam.carpet(this.carpet.last);
        break;
      case 'lance':
        r = this.lance.call(at, !!o.roof, name);
        if (!r.startsWith('error') && this.lance.cur) this.cam.lance(this.lance.cur);
        break;
      default:
        r = `error: unknown strike ${kind}`;
    }
    if (!r.startsWith('error')) this.calls[kind]++;
    return r;
  }
}

let sys: AirstrikesFeature | null = null;

registerFeature({
  name: NAME,
  ids: ['X05'],
  slot: 'postVehicle',
  create: (ctx) => {
    sys = new AirstrikesFeature(ctx);
    return sys;
  },
});

// ─────────────────────────────── geometry helpers (ABSOLUTE) ───────────────────────────────

/** Compass heading (deg, 0 = north / −Z, 90 = east / +X) the camera looks along. */
function camHeading(ctx: GameContext): number {
  ctx.engine.camera.getWorldDirection(_f);
  return headingOf(_f.x, _f.z);
}

/**
 * Where the crosshair is (LOCAL into out, y = the surface): the live laser dot, else the camera ray (3 km: colliders,
 * structures, the natural terrain), else the ground 250 m ahead. Returns whether it is on a building.
 */
function crosshair(ctx: GameContext, out: THREE.Vector3): boolean {
  if (sys?.designator.liveDot(out)) return sys.designator.mark.roof;
  const cam = ctx.engine.camera;
  cam.getWorldDirection(_f);
  _o.copy(cam.position);
  if (designate(ctx, _o, _f, ACFG.designator.range, _des)) {
    out.copy(_des.p);
    return _des.roof;
  }
  const h = len2(_f.x, _f.z) || 1;
  out.set(_o.x + (_f.x / h) * 250, 0, _o.z + (_f.z / h) * 250);
  out.y = surfaceAt(ctx, out.x, out.z);
  return false;
}

/** A line of `len` m at compass `hdg` from `p` (or centred on it). */
function lineAt(p: MapPoint, hdg: number, len: number, centred: boolean): MapPoint[] {
  const dx = Math.sin(hdg * DEG);
  const dz = -Math.cos(hdg * DEG);
  const a = centred ? len / 2 : 0;
  return [
    { ax: p.ax - dx * a, az: p.az - dz * a },
    { ax: p.ax + dx * (len - a), az: p.az + dz * (len - a) },
  ];
}

/** Heading from you to an ABSOLUTE point (the camera's when you stand on it). */
function headingFromYou(ctx: GameContext, p: MapPoint): number {
  const off = ctx.origin.offset;
  if (playerAt(ctx, _me)) {
    const dx = p.ax - (_me.x + off.x);
    const dz = p.az - (_me.z + off.z);
    if (len2(dx, dz) > 5) return headingOf(dx, dz);
  }
  return camHeading(ctx);
}

const clampLen = (m: number) => THREE.MathUtils.clamp(m, ACFG.artillery.minLength, ACFG.artillery.maxLength);
const countFor = (len: number) =>
  THREE.MathUtils.clamp(Math.round(len / Math.max(1, ACFG.artillery.spacing)), ACFG.artillery.minCount, ACFG.artillery.maxCount);

/** A barrage on a map target: ship = follow it along its hull; spot / place = centred, walking away from you. */
function onTarget(ctx: GameContext, t: MapTarget): string {
  if (!sys) return 'error: airstrikes are off';
  if (t.kind === 'ship' && t.id) {
    const m = mapMarkers.find(ctx, 'ship', t.id);
    if (!m) return `error: that ship is gone`;
    const L = Math.max(30, m.length ?? 120);
    return sys.artillery({
      points: lineAt({ ax: m.ax, az: m.az }, m.heading, L * 1.2, true),
      name: m.name || t.name,
      count: THREE.MathUtils.clamp(Math.round(L / 9), ACFG.artillery.minCount, 30),
      follow: { kind: 'ship', id: t.id, length: L },
    });
  }
  const p = { ax: t.ax, az: t.az };
  return sys.artillery({ points: lineAt(p, headingFromYou(ctx, p), ACFG.artillery.length, true), name: t.name || 'the spot' });
}

/** Cruise / lance / carpet on a map target (a ship: cruise chases it, the lance leads it). */
function strikeTarget(ctx: GameContext, kind: StrikeKind, t: MapTarget): string {
  if (!sys) return 'error: airstrikes are off';
  let ax = t.ax, az = t.az;
  let ship: string | null = null;
  let name = t.name || 'the spot';
  let y: number | undefined;
  if (t.kind === 'ship' && t.id) {
    const m = mapMarkers.find(ctx, 'ship', t.id);
    if (!m) return 'error: that ship is gone';
    ship = t.id;
    name = m.name || name;
    y = CONFIG.world.waterLevel + 7;
    if (kind === 'lance') {
      // where it will be when the lance lands
      const lead = (m.speed ?? 0) * (ACFG.lance.descentS + ACFG.lance.heaveS * 0.5);
      ax = m.ax + Math.sin(m.heading * DEG) * lead;
      az = m.az - Math.cos(m.heading * DEG) * lead;
    } else {
      ax = m.ax;
      az = m.az;
    }
  }
  const p = { ax, az };
  if (kind === 'carpet') {
    const hdg = t.kind === 'ship' ? (mapMarkers.find(ctx, 'ship', t.id ?? '')?.heading ?? headingFromYou(ctx, p)) : headingFromYou(ctx, p);
    const L = ACFG.carpet.length;
    const a = lineAt(p, hdg, L, true)[0];
    return sys.strike('carpet', { ax: a.ax, az: a.az, heading: hdg, length: L, name });
  }
  return sys.strike(kind, { ax, az, y, name, ship, heading: headingFromYou(ctx, p) });
}

function report(ctx: GameContext, r: string): void {
  if (r.startsWith('error')) ctx.events.emit('toast', { text: `⚠ ${r.replace(/^error:?\s*/, '')}`, ms: 2200 });
}

// ─────────────────────────────── map actions (U02) ───────────────────────────────

registerMapAction({
  id: 'line.artillery',
  label: (t) => (t.points && t.points.length >= 2 ? `Artillery · ${countFor(Math.min(lineLength(t.points), ACFG.artillery.maxLength))}` : null),
  icon: '🎯',
  targets: ['line'],
  feature: NAME,
  order: 15,
  tone: 'danger',
  aliases: ['artilleryline', 'artyline'],
  doc: 'an unseen battery walks shells down the line: a ranging round (white smoke), then one shell every 0.5 s, start to end (X05)',
  when: () => !!sys,
  run: (t) => (sys ? sys.artillery({ points: t.points ?? [], name: 'your line' }) : 'error: airstrikes are off'),
});

registerMapAction({
  id: 'line.carpet',
  label: (t) => (t.points && t.points.length >= 2 ? 'Carpet bomb this line' : null),
  icon: '✈',
  targets: ['line'],
  feature: NAME,
  order: 16,
  tone: 'danger',
  aliases: ['carpetline', 'bomberline'],
  doc: 'carpet bombing from the line\'s first point toward its last (300–2,500 m): a flight of three jets lays a walking stick of bombs (X05)',
  when: () => !!sys,
  run: (t) => {
    if (!sys) return 'error: airstrikes are off';
    const pts = t.points ?? [];
    if (pts.length < 2) return 'error: draw a line first';
    const a = pts[0], b = pts[pts.length - 1];
    return sys.strike('carpet', { ax: a.ax, az: a.az, heading: headingOf(b.ax - a.ax, b.az - a.az), length: len2(b.ax - a.ax, b.az - a.az), name: 'your line' });
  },
});

registerMapAction({
  id: 'strike.artillery',
  label: (t) => (t.kind === 'ship' ? 'Shell it' : 'Artillery here'),
  icon: '🎯',
  targets: ['ground', 'place', 'ship'],
  feature: NAME,
  order: 25,
  tone: 'danger',
  aliases: ['artillery', 'arty'],
  doc: 'artillery barrage: 24 shells walking 400 m through the spot, away from you (a ship: every shell chases it, stern to bow) (X05)',
  when: () => !!sys,
  run: (t, ctx) => onTarget(ctx, t),
});

registerMapAction({
  id: 'strike.cruise',
  label: (t) => (t.kind === 'ship' ? 'Cruise missiles on it' : 'Cruise missiles here'),
  icon: '🚀',
  targets: ['ground', 'place', 'ship'],
  feature: NAME,
  order: 26,
  tone: 'danger',
  aliases: ['cruise'],
  doc: '3 cruise missiles from 6 km over the lowest ground, 50 m over the terrain, pop-up and dive (≈ 25 s; a ship: they chase it) (X05)',
  when: () => !!sys,
  run: (t, ctx) => strikeTarget(ctx, 'cruise', t),
});

registerMapAction({
  id: 'strike.lance',
  label: (t) => (sys && sys.lance.wait() > 0 ? `Sky Lance (${Math.ceil(sys.lance.wait())} s)` : t.kind === 'ship' ? 'Sky Lance it' : 'Sky Lance here'),
  icon: '☄',
  targets: ['ground', 'place', 'ship'],
  feature: NAME,
  order: 27,
  tone: 'danger',
  aliases: ['lance', 'skylance'],
  doc: 'the Sky Lance: a white line from the sky in 4 s, the ground heaves into a 120 m dome, then the blast (r 60) and a crater; one per 20 s (X05)',
  when: () => !!sys,
  run: (t, ctx) => strikeTarget(ctx, 'lance', t),
});

registerMapAction({
  id: 'strike.carpet',
  label: () => 'Carpet bomb here',
  icon: '✈',
  targets: ['ground', 'place', 'ship'],
  feature: NAME,
  order: 28,
  tone: 'danger',
  aliases: ['carpet'],
  doc: 'carpet bombing: 1.2 km through the spot, flying away from you (a ship: along its course) (X05)',
  when: () => !!sys,
  run: (t, ctx) => strikeTarget(ctx, 'carpet', t),
});

// ─────────────────────────────── god menu (Chaos → Airstrikes) + Spawn ───────────────────────────────

const gctx = () => sys?.ctx ?? null;

function godHere(kind: StrikeKind, label: string): void {
  registerGodItem({
    id: `airstrikes.${kind}.here`, tab: 'chaos', section: 'Airstrikes', label, icon: STRIKE_INFO[kind].icon, feature: NAME, kind: 'button',
    onPress: () => {
      const ctx = gctx();
      if (ctx) report(ctx, ctx.commands.exec(`strike ${kind} here`));
    },
    command: `strike ${kind} here`,
  });
}

function godMap(kind: StrikeKind, label: string, title: string): void {
  registerGodItem({
    id: `airstrikes.${kind}.map`, tab: 'chaos', section: 'Airstrikes', label, icon: '🗺', feature: NAME, kind: 'button',
    onPress: () => {
      const ctx = gctx();
      if (!ctx) return;
      // after the god menu has closed
      window.setTimeout(() => {
        const M = ctx.features.map;
        let ok: boolean | undefined;
        if (kind === 'artillery' || kind === 'carpet') {
          ok = M?.pickLine(
            (pts) => {
              if (!pts || !sys) return;
              if (kind === 'artillery') report(ctx, sys.artillery({ points: pts, name: 'your line' }));
              else if (pts.length >= 2) {
                const a = pts[0], b = pts[pts.length - 1];
                report(ctx, sys.strike('carpet', { ax: a.ax, az: a.az, heading: headingOf(b.ax - a.ax, b.az - a.az), length: len2(b.ax - a.ax, b.az - a.az), name: 'your line' }));
              }
            },
            {
              title, icon: STRIKE_INFO[kind].icon, maxPoints: kind === 'carpet' ? 2 : undefined,
              hint: ctx.input.lastDevice === 'touch' ? 'Drag the line with one finger: the strike walks from its start to its end' : undefined,
            },
          );
        } else {
          ok = M?.pickPoint(
            (p) => {
              if (p) report(ctx, strikeTarget(ctx, kind, { kind: 'ground', ax: p.ax, az: p.az, name: 'the spot' }));
            },
            { title, icon: STRIKE_INFO[kind].icon },
          );
        }
        if (!ok) report(ctx, 'error: the map cannot open now');
      }, 90);
    },
    command: kind === 'artillery' ? 'strike artillery line 0 -200 0 -600' : kind === 'carpet' ? 'strike carpet line 0 -200 0 -1400' : `strike ${kind} 0 -400`,
  });
}

registerGodItem({
  id: 'airstrikes.designator', tab: 'chaos', section: 'Airstrikes', label: 'Laser designator (equip it)', icon: '🔴', feature: NAME, kind: 'button',
  onPress: () => {
    const ctx = gctx();
    if (ctx) report(ctx, ctx.commands.exec('weapon designator'));
  },
  command: 'weapon designator',
});
godHere('cruise', 'Cruise missiles · where you look');
godMap('cruise', 'Cruise missiles · tap a spot on the map', 'Where do the cruise missiles hit?');
godHere('artillery', 'Artillery · where you look');
godMap('artillery', 'Artillery · draw the line on the map', 'Draw the artillery line');
registerGodItem({
  id: 'airstrikes.artillery.spot', tab: 'chaos', section: 'Airstrikes', label: 'Artillery · tap a spot on the map', icon: '📍', feature: NAME, kind: 'button',
  onPress: () => {
    const ctx = gctx();
    if (!ctx) return;
    window.setTimeout(() => {
      const ok = ctx.features.map?.pickPoint(
        (p) => {
          if (p) report(ctx, onTarget(ctx, { kind: 'ground', ax: p.ax, az: p.az, name: 'the spot' }));
        },
        { title: 'Where does the barrage land?', icon: '🎯' },
      );
      if (!ok) report(ctx, 'error: the map cannot open now');
    }, 90);
  },
  command: 'strike artillery 0 -400',
});
godHere('carpet', 'Carpet bombing · where you look');
godMap('carpet', 'Carpet bombing · draw the run on the map', 'Draw the bombing run (start → end)');
godHere('lance', 'Sky Lance · where you look');
godMap('lance', 'Sky Lance · tap a spot on the map', 'Where does the Sky Lance fall?');
registerGodItem({
  id: 'airstrikes.cam', tab: 'chaos', section: 'Airstrikes', label: 'STRIKE CAM (films each strike)', icon: '🎥', feature: NAME, kind: 'toggle',
  get: () => ACFG.cam.on,
  set: (v) => {
    if (sys) sys.camOn = !!v;
    else ACFG.cam.on = !!v;
  },
  command: 'strikecam on',
});
registerGodItem({
  id: 'airstrikes.cancel', tab: 'chaos', section: 'Airstrikes', label: 'Cease fire', icon: '🏳', feature: NAME, kind: 'button',
  onPress: () => {
    const ctx = gctx();
    if (ctx) ctx.commands.exec('strike cancel');
  },
  command: 'strike cancel',
});

/** Spawn → Airstrikes: G04 places them at the crosshair / on the map (the line runs along the spawn yaw). */
function spawnable(kind: StrikeKind, name: string, footprint: number): void {
  registerSpawnable({
    id: `strike.${kind}`, name, icon: STRIKE_INFO[kind].icon, group: 'Airstrikes', feature: NAME, cost: { draws: kind === 'lance' ? 3 : 0 }, footprint,
    spawn(at, ctx): SpawnHandle | null {
      if (!sys) return null;
      const off = ctx.origin.offset;
      const p = { ax: at.position.x + off.x, az: at.position.z + off.z };
      const hdg = headingOf(Math.sin(at.yaw), Math.cos(at.yaw));
      let r: string;
      if (kind === 'artillery') r = sys.artillery({ points: lineAt(p, hdg, ACFG.artillery.length, true), name: 'the spot' });
      else if (kind === 'carpet') {
        const a = lineAt(p, hdg, ACFG.carpet.length, true)[0];
        r = sys.strike('carpet', { ax: a.ax, az: a.az, heading: hdg, name: 'the spot' });
      } else r = sys.strike(kind, { ax: p.ax, az: p.az, heading: hdg, name: 'the spot' });
      if (r.startsWith('error')) {
        report(ctx, r);
        return null;
      }
      const a = sys;
      return {
        get alive() {
          return a.busy();
        },
        get position() {
          return at.position;
        },
        despawn: () => void a.cancel(),
      };
    },
  });
}
spawnable('cruise', 'Cruise missile strike', 60);
spawnable('artillery', 'Artillery barrage', 200);
spawnable('carpet', 'Carpet bombing run', 600);
spawnable('lance', 'Sky Lance (orbital strike)', 120);

// ─────────────────────────────── video maker ───────────────────────────────

const STRIKE_DOC =
  'strike cruise|artillery|carpet|lance [here | me | tome | x z | nearest building | <place>] [heading deg] [length m] [count n] [far] · ' +
  'strike artillery|carpet line x1 z1 x2 z2 … · strike cancel · strike log · strike — call down the sky (X05). here = the laser dot ' +
  '(laser on) or the crosshair (3 km), me = your own position (DANGER CLOSE), tome = a line that walks toward you from where you look, ABSOLUTE x z. cruise: 3 missiles (count 1–6) from 6 km ' +
  '(far = 15 km), first impact ≈ 25 s, 1.5 s apart · artillery: ranging round ≈ 3.4 s, 24 shells from ≈ 6.4 s, 0.5 s apart, 400 m along ' +
  'the heading · carpet: 3 jets, bombs walk 1.2 km (300–2,500) from the point along the heading, first impact ≈ 18 s · lance: 4 s ' +
  'descent, 0.4 s heave, blast r 60 + crater, one per 20 s. Heading default = your camera.';

const KEYS = new Set(['heading', 'hdg', 'length', 'len', 'count', 'shells', 'n', 'missiles']);
const KIND_WORDS: Record<string, StrikeKind> = {
  cruise: 'cruise', missiles: 'cruise', missile: 'cruise', tomahawk: 'cruise',
  artillery: 'artillery', arty: 'artillery', barrage: 'artillery', shells: 'artillery',
  carpet: 'carpet', bomber: 'carpet', bombing: 'carpet', bombs: 'carpet',
  lance: 'lance', skylance: 'lance', orbital: 'lance', rod: 'lance',
};

function status(): string {
  if (!sys) return 'error: airstrikes are off';
  const a = sys.arty.info(), c = sys.cruise.info(), l = sys.lance.info(), k = sys.carpet.info();
  const parts: string[] = [];
  if (a.active) parts.push(`🎯 ${a.active} barrage(s) · ${a.shellsLeft} shells to land · next in ${a.nextS} s`);
  if (c.strikes) parts.push(`🚀 ${c.strikes} cruise strike(s) · ${c.inFlight} in the air`);
  if (l.falling) parts.push(`☄ Sky Lance: ${l.phase}`);
  if (k.runs) parts.push(`✈ ${k.runs} carpet run(s) · ${k.bombsLeft} bombs to drop`);
  const type = STRIKE_INFO[sys.designator.kind];
  const head = `designator: ${type.icon} ${type.name} · Sky Lance ${l.readyIn > 0 ? `in ${l.readyIn} s` : 'ready'} · STRIKE CAM ${ACFG.cam.on ? 'on' : 'off'}`;
  return parts.length ? `${parts.join(' · ')} · ${head}` : `nothing inbound (strike cruise here) · ${head}`;
}

function strikeLog(): string {
  if (!sys) return 'error: airstrikes are off';
  const out: string[] = [];
  const c = sys.cruise.log;
  if (c) out.push(`cruise on ${c.name} (${c.mark.x} ${c.mark.z}): launched ${c.launchKm} km out, bearing ${c.bearing}° · impacts ${c.impacts.length ? c.impacts.map((d) => `${d} m`).join(', ') : 'none yet'} from the mark${c.downed ? ` · ${c.downed} shot down` : ''} · min AGL en route ${c.minAgl < 0 ? '—' : `${c.minAgl} m`}`);
  const l = sys.lance.log;
  if (l) out.push(`lance on ${l.name} (${l.mark.x} ${l.mark.z}): depth ${l.depth} m · dome r ${l.domeR} · lifted ${l.lifted} bodies · blast r ${l.blastR} · crater ${l.crater ? `r ${l.crater}` : 'none (D04 off / water)'}${l.summit ? ' · summit sheared' : ''}${l.water ? ' · on water' : ''}`);
  const a = sys.arty.impacts();
  if (a.length) out.push(`artillery: ${a.length} impacts along the line ${a.map((d) => Math.round(d)).join(' ')} m`);
  const k = sys.carpet.log;
  if (k) out.push(`carpet on ${k.name}: ${k.bombs} bombs · impacts along ${k.impactsAlong.join(' ')} m`);
  return out.length ? out.join('\n') : 'no strike yet';
}

function strikeCmd(args: string[], ctx: GameContext): string {
  const w = args.map((a) => a.toLowerCase());
  const sub = w[0] ?? 'status';
  if (!sys) return 'error: airstrikes are off';
  if (sub === 'status' || sub === 'info') return status();
  if (sub === 'log') return strikeLog();
  if (sub === 'cancel' || sub === 'off' || sub === 'stop' || sub === 'ceasefire') {
    const n = sys.cancel();
    return n ? `🏳 cease fire: ${n} strike(s) stopped (munitions in the air still land)` : 'nothing to stop';
  }
  const kind = KIND_WORDS[sub];
  if (!kind) return `error: ${STRIKE_DOC}`;
  const rest = w.slice(1);
  let heading: number | null = null;
  let length: number | undefined;
  let count: number | undefined;
  let far = false;
  const words: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const k = rest[i];
    if (KEYS.has(k)) {
      const v = parseFloat(rest[i + 1] ?? '');
      i++;
      if (!Number.isFinite(v)) return `error: ${k} needs a number`;
      if (k === 'heading' || k === 'hdg') heading = ((v % 360) + 360) % 360;
      else if (k === 'length' || k === 'len') length = v;
      else count = Math.round(v);
    } else if (k === 'far') far = true;
    else words.push(k);
  }
  const off = ctx.origin.offset;
  if (words[0] === 'line' && (kind === 'artillery' || kind === 'carpet')) {
    const nums = words.slice(1).map(parseFloat);
    const pts: MapPoint[] = [];
    for (let i = 0; i + 1 < nums.length; i += 2) if (Number.isFinite(nums[i]) && Number.isFinite(nums[i + 1])) pts.push({ ax: nums[i], az: nums[i + 1] });
    if (pts.length < 2) return `error: strike ${kind} line x1 z1 x2 z2 (ABSOLUTE)`;
    if (kind === 'artillery') return sys.artillery({ points: pts, name: 'the line', count: count !== undefined ? THREE.MathUtils.clamp(count, ACFG.artillery.minCount, ACFG.artillery.maxCount) : undefined });
    const a = pts[0], b = pts[pts.length - 1];
    return sys.strike('carpet', { ax: a.ax, az: a.az, heading: headingOf(b.ax - a.ax, b.az - a.az), length: len2(b.ax - a.ax, b.az - a.az), name: 'the line' });
  }
  let name: string;
  let roof = false;
  if (!words.length || words[0] === 'here' || words[0] === 'crosshair' || words[0] === 'there' || words[0] === 'dot') {
    roof = crosshair(ctx, _v);
    name = sys.designator.liveDot(_o) ? 'the laser dot' : 'the crosshair';
  } else if (words[0] === 'me' || words[0] === 'player' || words[0] === 'you') {
    if (!playerAt(ctx, _me)) return 'error: no player position';
    _v.copy(_me);
    _v.y = surfaceAt(ctx, _v.x, _v.z);
    name = 'your position';
  } else if (words[0] === 'tome' || words[0] === 'toward' || words[0] === 'towards') {
    // a line strike that walks TOWARD you: it starts `length` m out where you look and ends on you (DANGER CLOSE)
    if (!playerAt(ctx, _me)) return 'error: no player position';
    const L = kind === 'carpet' ? (length ?? ACFG.carpet.length) : clampLen(length ?? ACFG.artillery.length);
    const h = (heading ?? camHeading(ctx)) * DEG;
    _v.set(_me.x + Math.sin(h) * L, 0, _me.z - Math.cos(h) * L);
    _v.y = surfaceAt(ctx, _v.x, _v.z);
    heading = (((heading ?? camHeading(ctx)) + 180) % 360 + 360) % 360;
    length = L;
    name = 'the road toward you';
  } else if (words[0] === 'nearest' && (words[1] === 'building' || words[1] === 'tower' || !words[1])) {
    const b = nearestBuilding(ctx, _v);
    if (!b) return 'error: no building near you';
    roof = true;
    name = b;
  } else {
    const nums = words.map(parseFloat);
    if (words.length >= 2 && Number.isFinite(nums[0]) && Number.isFinite(nums[1])) {
      _v.set(nums[0] - off.x, 0, nums[1] - off.z);
      _v.y = surfaceAt(ctx, _v.x, _v.z);
      name = `${Math.round(nums[0])} ${Math.round(nums[1])}`;
    } else {
      const t = ctx.commands.findTarget(words);
      if (!t) return `error: no place "${words.join(' ')}" (here | me | x z | nearest building | a place name)`;
      _v.set(t.x - off.x, 0, t.z - off.z);
      _v.y = surfaceAt(ctx, _v.x, _v.z);
      name = t.name;
    }
  }
  return sys.strikeLocal(kind, _v, { heading: heading ?? undefined, length, count, far, roof, name });
}

/** The nearest CityData building to you: its roof centre (LOCAL) into out; returns its label or null. */
function nearestBuilding(ctx: GameContext, out: THREE.Vector3): string | null {
  const list = ctx.world?.data?.buildings;
  if (!list?.length) return null;
  const ref = playerAt(ctx, _me) ? _me : ctx.engine.camera.position;
  let best = -1;
  let bd = Infinity;
  for (let i = 0; i < list.length; i++) {
    const b = list[i];
    const d = (b.x - ref.x) ** 2 + (b.z - ref.z) ** 2;
    if (d < bd && d > 25 * 25) {
      bd = d;
      best = i;
    }
  }
  if (best < 0) return null;
  const b = list[best];
  out.set(b.x, b.y + b.h, b.z);
  return `the ${Math.round(b.h)} m building ${Math.round(Math.sqrt(bd))} m away`;
}

registerAgentCommand('strike', (args, _raw, ctx) => strikeCmd(args, ctx), STRIKE_DOC, { feature: NAME, aliases: ['airstrike'] });

registerAgentCommand(
  'strikecam',
  (args) => {
    if (!sys) return 'error: airstrikes are off';
    const a = (args[0] ?? '').toLowerCase();
    if (a === 'on' || a === 'off') sys.camOn = a === 'on';
    else if (!a || a === 'toggle') sys.camOn = !ACFG.cam.on;
    else return 'error: strikecam on|off';
    return `🎥 STRIKE CAM ${ACFG.cam.on ? 'on: each strike gets its shot (offered to the director first)' : 'off: your camera stays yours'}`;
  },
  'strikecam on|off — the cinematic camera of each strike (cruise chase + target cut, artillery side shot, Sky Lance ground shot, DANGER CLOSE cut to your car). Default on.',
  { feature: NAME },
);

/** X06: the orbital laser along places / ABSOLUTE points separated by `to`. */
function laserPath(args: string[], ctx: GameContext): string {
  const doom = ctx.features.doomsday;
  if (!doom) return 'error: doomsday weapons are off';
  const groups: string[][] = [[]];
  for (const w of args.map((x) => x.toLowerCase())) {
    if (w === 'to' || w === '->' || w === 'then') groups.push([]);
    else groups[groups.length - 1].push(w);
  }
  const pts: MapPoint[] = [];
  const names: string[] = [];
  const off = ctx.origin.offset;
  for (const g of groups) {
    if (!g.length) continue;
    const nums = g.map(parseFloat);
    if (g.length >= 2 && Number.isFinite(nums[0]) && Number.isFinite(nums[1])) {
      for (let i = 0; i + 1 < nums.length; i += 2) if (Number.isFinite(nums[i]) && Number.isFinite(nums[i + 1])) pts.push({ ax: nums[i], az: nums[i + 1] });
      names.push(`${Math.round(nums[0])} ${Math.round(nums[1])}`);
    } else if (g[0] === 'here' || g[0] === 'crosshair') {
      crosshair(ctx, _v);
      pts.push({ ax: _v.x + off.x, az: _v.z + off.z });
      names.push('the crosshair');
    } else if (g[0] === 'me') {
      if (!playerAt(ctx, _me)) return 'error: no player position';
      pts.push({ ax: _me.x + off.x, az: _me.z + off.z });
      names.push('you');
    } else {
      const t = ctx.commands.findTarget(g);
      if (!t) return `error: no place "${g.join(' ')}"`;
      pts.push({ ax: t.x, az: t.z });
      names.push(t.name);
    }
  }
  if (pts.length < 2) return 'error: laser path <place | x z> to <place | x z> [to …] (ABSOLUTE x z)';
  return doom.laserPath(pts, names.join(' → '));
}

registerAgentCommand(
  'laser',
  (args, _raw, ctx) => {
    const a = (args[0] ?? '').toLowerCase();
    // X06: `laser path <place | x z> to <place | x z> [to …]` = the orbital laser along that path
    if (a === 'path' || a === 'orbital') return laserPath(args.slice(1), ctx);
    if (!sys) return 'error: airstrikes are off';
    if (a === 'on' || a === 'off') sys.designator.forced = a === 'on';
    else if (!a || a === 'toggle') sys.designator.forced = !sys.designator.forced;
    else return 'error: laser on|off';
    return sys.designator.forced
      ? '🔴 laser on: the designator dot follows the crosshair (strike … here uses it)'
      : '🔴 laser off (the designator still paints while you hold ALT with it)';
  },
  'laser path <place | x z> to <place | x z> [to …] — X06: the orbital laser (a 20 m beam from space) follows the path (6–14 s) and carves a molten trench · '
    + 'laser on|off — the laser designator\'s red beam + dancing dot where the camera looks (for filming; `strike … here` aims at the dot).',
  { feature: NAME },
);

registerAgentState(NAME, () => {
  if (!sys) return null;
  const a = sys.arty.info(), c = sys.cruise.info(), l = sys.lance.info(), k = sys.carpet.info();
  const d = sys.designator.info();
  return {
    type: d.type, laser: d.laser, dot: d.dot, aiming: d.aiming,
    barrages: a.active, shellsLeft: a.shellsLeft, nextS: a.nextS,
    cruise: c, lance: l, carpet: k,
    cam: { on: ACFG.cam.on, filming: sys.cam.active },
    called: sys.calls, shells: sys.arty.fired, missiles: sys.cruise.fired, bombs: sys.carpet.fired, lances: sys.lance.fired,
  };
});

registerCodex({
  id: 'X05',
  title: 'Airstrikes',
  pitch: 'Paint a target, then cruise missiles, artillery, a bomber or an orbital lance arrive.',
  category: 'Weapons',
  feature: NAME,
  actions: ['weapon.alt', 'weapon.fire', 'weapon.next', 'weapon.prev'],
  controls: {
    pc: 'Weapon wheel (hold Z) → Tools → 🔴 Laser designator · hold I / right mouse = laser (red dot, 3 km) · [ ] = strike type (Cruise · Artillery · Carpet · Sky Lance, on the chip) · J / left mouse = call it on the dot (artillery / carpet: hold and drag the mouse for the line\'s heading) · Tab → Chaos → Airstrikes · N map → a spot or a drawn line → 🚀 / 🎯 / ✈ / ☄ · 🎥 chip = STRIKE CAM',
    pad: 'WHEEL hold → designator · ALT hold = laser · WHEEL tap = strike type · FIRE = call it · GOD → Chaos → Airstrikes · MAP → A on a spot → the strike buttons',
    phone: 'WEAPON chip (long-press) → designator · hold MARK = laser · tap the chip = strike type · FIRE = call it · ☰ GOD → Chaos → Airstrikes → tap the map · MAP → long-press a spot',
  },
  tryIt: 'day; car; teleport downtown; weapon designator; laser on; wait 1; strike lance here',
});
