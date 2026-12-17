/**
 * P06 · BOMBER RUNS (T7). Draw a line across anything: the Stormcrow B-12 arrives low and heavy from the horizon with
 * two Viper escorts, opens its bay and walks a string of bombs down the line from end to end; the BOMBER CAM films it.
 *  - BomberRun.ts: run geometry + release maths, the bomber / escorts as P04 sky planes on a RouteCtrl (route.ts),
 *    bombs (X01 dropped), the full-bay crash when it is shot down.
 *  - Dud.ts: the last bomb sticks in the road ticking, 8 s.  BomberCam.ts: the cinematic.
 *  - God menu Chaos → Airstrikes ("Call a bomber" = draw on the map, "… here" = the crosshair + your heading), Spawn →
 *    Airstrikes, X05's carpet bombing (map line / laser / `strike carpet`) now calls the bomber, video maker
 *    `bomber run …` / `bombercam on|off` / `bomber cancel`, `gca.json().features.bomber`.
 */
import * as THREE from 'three';
import type { GameContext, HudButtonHandle } from '../../game/contracts';
import { registerFeature, type FeatureSystem } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerPlayable, registerSpawnable } from '../../game/registry';
import { planePlayable } from '../../game/control/planePlayable';
import type { MapPoint } from '../../ui/map/pick';
import { StrikeSound } from '../airstrikes/sound';
import { DangerFlash, DEG, headingOf, playerAt, surfaceAt } from '../airstrikes/util';
import { designate, type Designation } from '../airstrikes/Designator';
import { len2 } from '../../core/math';
import { BCFG } from './config';
import { BomberRuns, type RunOpts } from './BomberRun';
import { BomberCam } from './BomberCam';
import { Duds } from './Dud';
import { BecomeBomber } from './Become';

const NAME = 'bomber';

/** ctx.features.bomber: other features call runs (X05's carpet bombing duck-types `run`). */
export interface BomberApi {
  /** A run from ABSOLUTE (ax, az) along compass `heading` (deg) for `length` m. Report text ("error: …"). */
  run(o: { ax: number; az: number; heading: number; length: number; name: string }): string;
  /** A run down an ABSOLUTE line A→B (options: low / high, incendiary, escort). Report text. */
  call(o: RunOpts): string;
  cancel(): number;
  camOn: boolean;
}

declare module '../../game/features' {
  interface FeatureMap {
    bomber: BomberApi;
  }
}

interface Saved {
  cam: boolean;
}

const _v = new THREE.Vector3();
const _f = new THREE.Vector3();
const _o = new THREE.Vector3();
const _des: Designation = { p: new THREE.Vector3(), n: new THREE.Vector3(0, 1, 0), roof: false };

class BomberFeature implements FeatureSystem, BomberApi {
  readonly name = NAME;
  readonly sound: StrikeSound;
  readonly danger: DangerFlash;
  readonly runs: BomberRuns;
  readonly duds: Duds;
  readonly cam: BomberCam;
  readonly become: BecomeBomber;
  private save: { readonly data: Saved; update(fn: (d: Saved) => void): void } | null = null;
  private chip: HudButtonHandle | null = null;
  private offs: (() => void)[] = [];

  constructor(readonly ctx: GameContext) {
    this.sound = new StrikeSound(ctx);
    this.danger = new DangerFlash(ctx);
    this.runs = new BomberRuns(ctx, this.sound, this.danger);
    this.duds = new Duds(ctx, this.sound);
    this.cam = new BomberCam(ctx, this.runs, this.duds);
    this.become = new BecomeBomber(ctx, this.sound);
    this.runs.onEvent = (k, r) => this.cam.event(k, r);
    this.runs.onDud = (ax, ay, az, dx, dz) => void this.duds.add(ax, ay, az, dx, dz);
    // 🎥 BOMBER CAM chip (top bar) while a run is on: tap = on / off
    this.chip = ctx.ui.addButton({
      id: 'bomber.cam', slot: 'chip', label: 'BOMBER CAM', icon: '🎥', modes: 'all', priority: 7,
      visible: () => this.runs.active > 0 || this.cam.active, active: () => this.cam.active, onPress: () => this.toggleCam(),
    });
  }

  init(): void {
    const { ctx } = this;
    this.save = ctx.save.feature<Saved>(NAME, { cam: true });
    BCFG.cam.on = this.save.data.cam !== false;
    this.runs.init();
    this.duds.init();
    this.become.init();
    this.offs.push(
      // Reset (R) ends the cinematic; bombs already falling land, the bomber flies on
      ctx.events.on('carReset', () => this.cam.stop()),
      ctx.events.on('physicsBudget.cleanup', () => {
        this.duds.clear();
        // Z08-d: the runs' bombers + escorts leave the sky outright (not a 20 s pinned fly-away)
        this.cam.stop();
        this.runs.cancel(true);
      }),
      // T1 hook (HEALTH-583): the cinematic's smoothed pose is LOCAL: shift it with the world (else a 128 m jump)
      ctx.events.on('originShift', (e) => this.cam.shift(e.delta.x, e.delta.z)),
    );
  }

  update(dt: number): void {
    this.runs.update(dt);
    this.duds.update(dt);
    this.become.update(dt);
  }

  dispose(): void {
    for (const o of this.offs) o();
    this.offs.length = 0;
    this.cam.dispose();
    this.runs.dispose();
    this.duds.dispose();
    this.become.dispose();
    this.sound.dispose();
    this.danger.dispose();
    this.chip?.remove();
    this.chip = null;
    this.ctx.tasks.cancel(NAME);
  }

  // ───────────────────────────── API ─────────────────────────────
  run(o: { ax: number; az: number; heading: number; length: number; name: string }): string {
    const dx = Math.sin(o.heading * DEG), dz = -Math.cos(o.heading * DEG);
    const L = o.length || BCFG.run.length;
    return this.call({ ax: o.ax, az: o.az, bx: o.ax + dx * L, bz: o.az + dz * L, name: o.name });
  }

  call(o: RunOpts): string {
    return this.runs.call(o);
  }

  cancel(): number {
    this.cam.stop();
    return this.runs.cancel();
  }

  get camOn(): boolean {
    return BCFG.cam.on;
  }

  set camOn(on: boolean) {
    BCFG.cam.on = on;
    this.save?.update((d) => void (d.cam = on));
    if (!on) this.cam.stop();
    else if (this.runs.last) this.cam.start(this.runs.last);
  }

  toggleCam(): void {
    this.camOn = !BCFG.cam.on;
    this.ctx.events.emit('toast', { text: BCFG.cam.on ? '🎥 BOMBER CAM on' : '🎥 BOMBER CAM off · your camera stays yours', ms: 1300 });
  }
}

let sys: BomberFeature | null = null;
registerFeature({ name: NAME, ids: ['P06'], slot: 'postVehicle', order: 3, create: (ctx) => (sys = new BomberFeature(ctx)) });

// Become → Planes → the Stormcrow (FIRE = bombs, ALT = bay doors: Become.ts)
registerPlayable({
  id: 'plane.bomber', name: 'Stormcrow B-12 bomber', icon: '✈', group: 'Planes', mode: 'plane', feature: NAME, air: true,
  minAgl: 300, cruise: 200, get: (ctx) => planePlayable(ctx, 'bomber'),
});

// ───────────────────────────── helpers ─────────────────────────────
const report = (ctx: GameContext, r: string) => ctx.events.emit('toast', { text: r.startsWith('error') ? `⚠ ${r.slice(7)}` : r.split(' · ')[0], ms: 2200 });

function camHeading(ctx: GameContext): number {
  ctx.engine.camera.getWorldDirection(_f);
  return headingOf(_f.x, _f.z);
}

/** Where the crosshair points (LOCAL into out): the camera ray (3 km), else the ground 250 m ahead. */
function crosshair(ctx: GameContext, out: THREE.Vector3): void {
  const cam = ctx.engine.camera;
  cam.getWorldDirection(_f);
  _o.copy(cam.position);
  if (designate(ctx, _o, _f, 3000, _des)) {
    out.copy(_des.p);
    return;
  }
  const h = len2(_f.x, _f.z) || 1;
  out.set(_o.x + (_f.x / h) * 250, 0, _o.z + (_f.z / h) * 250);
  out.y = surfaceAt(ctx, out.x, out.z);
}

/** A point phrase → ABSOLUTE x/z + name: here | me | x z | a place. Consumes the words it used. */
function point(ctx: GameContext, words: string[]): { ax: number; az: number; name: string } | string {
  const off = ctx.origin.offset;
  const w0 = words[0];
  if (!words.length || w0 === 'here' || w0 === 'crosshair' || w0 === 'there') {
    if (words.length) words.shift();
    crosshair(ctx, _v);
    return { ax: _v.x + off.x, az: _v.z + off.z, name: 'the crosshair' };
  }
  if (w0 === 'me' || w0 === 'player' || w0 === 'you') {
    words.shift();
    if (!playerAt(ctx, _v)) return 'error: no player position';
    return { ax: _v.x + off.x, az: _v.z + off.z, name: 'your position' };
  }
  const a = parseFloat(words[0]), b = parseFloat(words[1] ?? '');
  if (Number.isFinite(a) && Number.isFinite(b)) {
    words.splice(0, 2);
    return { ax: a, az: b, name: `${Math.round(a)} ${Math.round(b)}` };
  }
  // a place: the longest prefix findTarget knows
  for (let n = words.length; n >= 1; n--) {
    const t = ctx.commands.findTarget(words.slice(0, n));
    if (t) {
      words.splice(0, n);
      return { ax: t.x, az: t.z, name: t.name };
    }
  }
  return `error: no place "${words.join(' ')}" (here | me | x z | a place name)`;
}

const KEYS = new Set(['heading', 'hdg', 'length', 'len']);

function runCmd(args: string[], ctx: GameContext): string {
  if (!sys) return 'error: bomber runs are off';
  const words: string[] = [];
  let heading: number | null = null;
  let length: number | null = null;
  let alt: RunOpts['alt'] = 'normal';
  let incendiary = false;
  let escort = true;
  for (let i = 0; i < args.length; i++) {
    const k = args[i];
    if (KEYS.has(k)) {
      const v = parseFloat(args[i + 1] ?? '');
      i++;
      if (!Number.isFinite(v)) return `error: ${k} needs a number`;
      if (k === 'heading' || k === 'hdg') heading = ((v % 360) + 360) % 360;
      else length = v;
    } else if (k === 'low' || k === 'high') alt = k;
    else if (k === 'incendiary' || k === 'fire' || k === 'napalm') incendiary = true;
    else if (k === 'escort' && (args[i + 1] === 'off' || args[i + 1] === 'none' || args[i + 1] === 'no')) {
      escort = false;
      i++;
    } else if (k === 'noescort') escort = false;
    else words.push(k);
  }
  const ti = words.indexOf('to');
  const startW = ti >= 0 ? words.slice(0, ti) : words;
  const a = point(ctx, startW.slice());
  if (typeof a === 'string') return a;
  let bx: number, bz: number;
  let name = a.name;
  if (ti >= 0) {
    const b = point(ctx, words.slice(ti + 1));
    if (typeof b === 'string') return b;
    bx = b.ax;
    bz = b.az;
    name = `${a.name} → ${b.name}`;
    if (length !== null) {
      const L = len2(bx - a.ax, bz - a.az) || 1;
      bx = a.ax + ((bx - a.ax) / L) * length;
      bz = a.az + ((bz - a.az) / L) * length;
    }
  } else {
    const h = (heading ?? camHeading(ctx)) * DEG;
    const L = length ?? BCFG.run.length;
    // a place: the run walks THROUGH it (centred); here / me / a coordinate pair: the line starts there
    const w0 = startW[0] ?? 'here';
    const centred = !/^-?\d/.test(w0) && !['here', 'crosshair', 'there', 'me', 'player', 'you'].includes(w0);
    const s0 = centred ? -L / 2 : 0;
    const ax = a.ax + Math.sin(h) * s0, az = a.az - Math.cos(h) * s0;
    a.ax = ax;
    a.az = az;
    bx = ax + Math.sin(h) * L;
    bz = az - Math.cos(h) * L;
  }
  return sys.call({ ax: a.ax, az: a.az, bx, bz, name, alt, incendiary, escort });
}

const DOC =
  'bomber run <here | me | x z | place> [to <here | me | x z | place> | heading deg] [length m] [low | high] [incendiary] [escort off] · ' +
  'bomber cancel · bomber log · bomber hit [energy] · bomber — the Stormcrow B-12 walks a string of bombs down a line (P06). ' +
  'A place / here = the line is centred on it (default 1,200 m along your camera heading); x z = the line starts there; ' +
  '`to` = an exact line A→B (300–2,500 m). Bombs every 30 m (≤ 60; low quality 40 m / 30), height 900 m over the highest ground ' +
  '(low 450, high 2,500), 720 km/h; ≈ 25 s inbound + ≈ 9 s of bombs; the last bomb is a dud that goes off 8 s after landing. ' +
  'hit = damage the bomber\'s fuselageCenter (default 900): it crashes with what is left in the bay (FULL BAY).';

registerAgentCommand(
  'bomber',
  (args, _raw, ctx) => {
    if (!sys) return 'error: bomber runs are off';
    const sub = args[0] ?? '';
    if (sub === 'run' || sub === 'call' || sub === 'strike') return runCmd(args.slice(1), ctx);
    if (sub === 'cancel' || sub === 'stop' || sub === 'abort') return `✈ ${sys.cancel()} bomber run(s) called off (bombs in the air still land)`;
    if (sub === 'log') {
      const r = sys.runs.last;
      const c = sys.runs.lastCrash;
      if (!r && !c) return 'no bomber run yet (bomber run downtown heading 90 length 900)';
      const out: string[] = [];
      if (r) {
        const al = r.along;
        out.push(`run on ${r.name}: ${r.bombs.length} bombs, phase ${r.phase}, line 0 → ${Math.round(r.len)} m · impacts ${r.impacts} along ${al.join(' ')} m`);
        if (al.length) out.push(`first impact ${al[0]} m from A, last ${al[al.length - 1]} m (B = ${Math.round(r.len)})`);
      }
      if (c) out.push(`last FULL BAY: ${c.bombs} bombs → ${c.rings} rings, ${c.blasts} blasts`);
      return out.join(' · ');
    }
    if (sub === 'hit' || sub === 'shoot' || sub === 'damage') {
      const r = sys.runs.last;
      if (!r || r.bomberId < 0) return 'error: no bomber in the air';
      const e = parseFloat(args[1] ?? '') || 900;
      ctx.skyTraffic?.damage(r.bomberId, 'fuselageCenter', e);
      return `🎯 ${e} on the Stormcrow's fuselageCenter (${r.bombs.length - r.next} bombs in the bay)`;
    }
    if (sub === 'cam') return ctx.commands.exec(`bombercam ${args.slice(1).join(' ')}`);
    if (sub && sub !== 'status' && sub !== 'info') return runCmd(args, ctx);
    const i = sys.runs.info();
    return i.runs ? `✈ ${i.runs} bomber run(s) · ${i.bombsLeft} bombs in the bay · ${i.phase} · BOMBER CAM ${sys.camOn ? 'on' : 'off'}` : `no bomber in the air · BOMBER CAM ${sys.camOn ? 'on' : 'off'} · ${DOC}`;
  },
  DOC,
  { feature: NAME, aliases: ['bombers', 'stormcrow'] },
);

registerAgentCommand(
  'bombercam',
  (args) => {
    if (!sys) return 'error: bomber runs are off';
    const a = args[0];
    if (a === 'on' || a === 'off') sys.camOn = a === 'on';
    else if (!a) sys.camOn = !sys.camOn;
    else return 'error: bombercam on|off';
    return `🎥 BOMBER CAM ${sys.camOn ? 'on' : 'off'}`;
  },
  'bombercam on|off · the cinematic camera of bomber runs (approach, bay, the walk, aftermath, the dud); saved (P06)',
  { feature: NAME },
);

registerAgentState(NAME, () => {
  if (!sys) return null;
  const r = sys.runs.last;
  return {
    runs: sys.runs.active, dropped: sys.runs.dropped, called: sys.runs.called, bayCrashes: sys.runs.bayCrashes, cam: sys.camOn, camActive: sys.cam.active,
    duds: sys.duds.list.length, dudsExploded: sys.duds.exploded,
    last: r ? { name: r.name, phase: r.phase, bombs: r.bombs.length, left: r.bombs.length - r.next, impacts: r.impacts, len: Math.round(r.len), alt: Math.round(r.alt), bomber: r.bomberId, escorts: r.escortIds.length, hit: r.hit } : null,
  };
});

// ───────────────────────────── god menu / spawn / map ─────────────────────────────
const gctx = () => sys?.ctx ?? null;

registerGodItem({
  id: 'bomber.call', tab: 'chaos', section: 'Airstrikes', label: 'Call a bomber · draw the line on the map', icon: '✈', feature: NAME, kind: 'button',
  onPress: () => {
    const ctx = gctx();
    if (!ctx) return;
    window.setTimeout(() => {
      const ok = ctx.features.map?.pickLine(
        (pts: MapPoint[] | null) => {
          if (!pts || pts.length < 2 || !sys) return;
          const a = pts[0], b = pts[pts.length - 1];
          report(ctx, sys.call({ ax: a.ax, az: a.az, bx: b.ax, bz: b.az, name: 'your line' }));
        },
        {
          title: 'Draw the bomber\'s line (start → end)', icon: '✈', maxPoints: 2,
          hint: ctx.input.lastDevice === 'touch' ? 'Drag the line with one finger: the bombs walk from its start to its end' : undefined,
        },
      );
      if (!ok) report(ctx, ctx.commands.exec('bomber run here'));
    }, 90);
  },
  command: 'bomber run downtown heading 90 length 1200',
});

registerGodItem({
  id: 'bomber.here', tab: 'chaos', section: 'Airstrikes', label: 'Call a bomber here (crosshair, your heading)', icon: '💣', feature: NAME, kind: 'button',
  onPress: () => {
    const ctx = gctx();
    if (ctx) report(ctx, ctx.commands.exec('bomber run here'));
  },
  command: 'bomber run here',
});

registerGodItem({
  id: 'bomber.cam', tab: 'chaos', section: 'Airstrikes', label: 'BOMBER CAM', icon: '🎥', feature: NAME, kind: 'toggle',
  get: () => BCFG.cam.on,
  set: (v) => {
    if (sys) sys.camOn = !!v;
    else BCFG.cam.on = !!v;
  },
  command: 'bombercam on',
});

registerSpawnable({
  id: 'bomber.run', name: 'Bomber run (Stormcrow B-12)', icon: '✈', group: 'Airstrikes', feature: NAME, footprint: 600,
  spawn: (at, ctx) => {
    if (!sys) return null;
    const off = ctx.origin.offset;
    // the line runs through the spot, away from you (heading = the spawn yaw)
    const dx = Math.sin(at.yaw), dz = Math.cos(at.yaw);
    const L = BCFG.run.length;
    const ax = at.position.x + off.x - (dx * L) / 2, az = at.position.z + off.z - (dz * L) / 2;
    const r = sys.call({ ax, az, bx: ax + dx * L, bz: az + dz * L, name: 'the spot' });
    report(ctx, r);
    if (r.startsWith('error')) return null;
    const run = sys.runs.last;
    return {
      get alive() {
        return !!run && !run.over;
      },
      get position() {
        const sp = run ? sys?.runs.bomber(run) : null;
        return sp ? sp.pos : null;
      },
      despawn: () => {
        if (!run || !sys) return;
        if (sys.cam.active) sys.cam.stop();
        sys.runs.cancelRun(run);
      },
    };
  },
});

registerCodex({
  id: 'P06', title: 'Bomber runs', pitch: 'Draw a line, a heavy bomber walks explosions down it.', category: 'Air', feature: NAME,
  controls: {
    pc: 'Tab → Chaos → Airstrikes → "Call a bomber" → drag the line on the map (or tap start, tap end) · "… here" = the crosshair + your heading · 🎥 chip = BOMBER CAM · shoot it down mid-run: FULL BAY · Become → Planes → Stormcrow: I / right mouse = bay doors, hold J / left mouse = bombs (CCIP line)',
    pad: 'GOD → Chaos → Airstrikes → Call a bomber · on the map: stick moves the cursor, FIRE sets the start, FIRE again the end · as the bomber: ALT = bay, FIRE = drop',
    phone: '☰ GOD → Airstrikes → Call a bomber → drag the line with one finger · 🎥 BOMBER CAM chip · as the bomber: BAY (r1) / ALT = doors, FIRE = drop',
  },
  tryIt: 'day; car; teleport downtown; wait 2; bomber run downtown heading 90 length 1200',
});
