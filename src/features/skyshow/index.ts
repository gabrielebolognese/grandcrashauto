/**
 * Y14 · SKY SHOWS (T7). Balloon fiestas (balloons/: a dawn mass ascension or a night glow field, analytic hits, fire
 * that jumps envelope to envelope) and aerobatic teams (airshow/: Daisy Chain props / Sunburst Nine jets flying a
 * looping display program with coloured smoke, a heart, a bomb-burst and a finale wall of fire; JOIN the formation).
 *  - God menu Chaos → Sky show, Spawn → Sky show, Teleport "Sunrise Balloon Fiesta" / "Air show (city beach)".
 *  - Video maker: `balloons …`, `balloon fire nearest`, `airshow …`, `pyro`, `watch airshow`; `gca.json().features.skyshow`.
 */
import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registerFeature, type FeatureSystem } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerPlace, registerSpawnable } from '../../game/registry';
import { designate, type Designation } from '../airstrikes/Designator';
import { registerMapAction } from '../../ui/map/actions';
import { headingOf, playerAt, surfaceAt } from '../airstrikes/util';
import { len2 } from '../../core/math';
import { SCFG } from './config';
import { Fiestas, type Fiesta, type FiestaMode, type Palette } from './balloons/Fiesta';
import { SPECIAL_LABEL, SPECIALS, type SpecialKind } from './balloons/BalloonMesh';
import { AirShows, TEAM_LABEL, type Team, type TeamKind } from './airshow/Team';
import { MAN_LABEL, MAN_NAMES, type ManName } from './airshow/Program';
import { ShowSound } from './ShowSound';
import { BIOME_FIESTAS, defOf, fiestaPlaces, fiestaSite, type BiomeFiestaDef } from './sites';

const NAME = 'skyshow';

export interface SkyShowApi {
  readonly fiestas: Fiestas;
  readonly shows: AirShows;
  readonly sound: ShowSound;
}

declare module '../../game/features' {
  interface FeatureMap {
    skyshow: SkyShowApi;
  }
}

const _v = new THREE.Vector3();
const _f = new THREE.Vector3();
const _o = new THREE.Vector3();
const _des: Designation = { p: new THREE.Vector3(), n: new THREE.Vector3(0, 1, 0), roof: false };

class SkyShowFeature implements FeatureSystem, SkyShowApi {
  readonly name = NAME;
  readonly fiestas: Fiestas;
  readonly shows: AirShows;
  readonly sound: ShowSound;
  private offs: (() => void)[] = [];
  private siteT = 0;
  private siteI = 0;
  /** A biome site key whose fiesta should lift off as soon as it exists (teleported there). */
  private ascendKey = '';
  /** Real seconds before a pending ascendKey gives up (a teleport that never arrived). */
  private ascendT = 0;
  private pid = -1;

  constructor(readonly ctx: GameContext) {
    this.fiestas = new Fiestas(ctx);
    this.shows = new AirShows(ctx);
    this.sound = new ShowSound(ctx, this.fiestas, this.shows);
    this.fiestas.sound = this.sound;
  }

  init(): void {
    const { ctx } = this;
    const C = SCFG.balloons.count;
    this.fiestas.init(Math.max(C.high, C.medium, C.low) * 2 + 20);
    this.shows.init();
    this.offs.push(
      // R: balloons and teams back to their schedule (wrecks clear with the breakup system)
      ctx.events.on('carReset', (e) => {
        if (e.keepScene) return; // T4 hook (FR-0019)
        for (const f of this.fiestas.list) this.fiestas.restart(f);
        this.shows.resetAll();
      }),
      ctx.events.on('physicsBudget.cleanup', () => {
        for (const f of this.fiestas.list) this.fiestas.restart(f);
      }),
      // Teleport → "Air show (city beach)": the show starts as you arrive
      ctx.events.on('teleport.arrived', (e) => {
        if (e.id === 'skyshow.airshow' && !this.shows.teams.length) this.report(ctx.commands.exec('airshow sunburst beach'));
        // a biome fiesta site: build it now, a dawn site lifts off as you arrive
        if (typeof e.id === 'string' && e.id.startsWith('skyshow.fiesta.')) {
          const d = defOf(e.id.slice(15));
          if (d) this.goSite(d);
        } else if (this.ascendKey) this.siteT = 0;
      }),
      ctx.events.on('balloonHit', (e) => this.sound.onBalloonHit(e.position, e.kind)),
      ctx.events.on('airshowCue', (e) => this.sound.onCue(e.name, e.team)),
    );
  }

  fixedUpdate(dt: number): void {
    if (this.ctx.game.state !== 'driving') return;
    if (this.pid < 0) this.pid = this.ctx.perf.id('skyshow.hits');
    this.ctx.perf.begin(this.pid);
    this.fiestas.fixedUpdate();
    this.ctx.perf.end(this.pid);
    this.shows.fixedUpdate(dt);
  }

  update(dt: number): void {
    if (this.ascendKey && (this.ascendT -= this.ctx.engine.realDt) <= 0) this.ascendKey = '';
    this.siteT -= dt;
    if (this.siteT <= 0) {
      this.siteT = 1;
      this.fixedSite();
      this.biomeSites();
    }
    this.fiestas.update(dt, this.ctx.engine.realDt);
    this.shows.update(dt);
  }

  uiUpdate(realDt: number): void {
    this.shows.uiUpdate(realDt);
    this.sound.update(realDt);
  }

  /** The fixed fiesta site runs while the camera is near it (W03 sites will add more). */
  private fixedSite(): void {
    const B = SCFG.balloons;
    const off = this.ctx.origin.offset;
    const cam = this.ctx.engine.camera.position;
    const d = len2(cam.x + off.x - B.siteAx, cam.z + off.z - B.siteAz) / 1000;
    const f = this.fiestas.list.find((q) => q.site === 'sunrise');
    if (!f && d < B.activeKm) this.fiestas.create({ ax: B.siteAx, az: B.siteAz, name: 'Sunrise Balloon Fiesta', fixed: true, site: 'sunrise', special: 'cow' });
    else if (f && d > B.dropKm) this.fiestas.remove(f);
  }

  /** Y14-b · W03 biome sites: one def per second (round robin, findBiome is cached), drop the far ones every second. */
  private biomeSites(): void {
    const S = SCFG.sites;
    const off = this.ctx.origin.offset;
    const cam = this.ctx.engine.camera.position;
    const ax = cam.x + off.x, az = cam.z + off.z;
    for (const f of this.fiestas.list) {
      if (!f.site || f.site === 'sunrise') continue;
      if (len2(f.cx - ax, f.cz - az) / 1000 > S.dropKm) {
        this.fiestas.remove(f);
        break;
      }
    }
    // a pending `fiesta go` site first (checked until it exists), else one def per tick
    const d = (this.ascendKey && defOf(this.ascendKey)) || BIOME_FIESTAS[this.siteI++ % BIOME_FIESTAS.length];
    if (this.fiestas.list.some((q) => q.site === d.key)) return;
    const s = fiestaSite(this.ctx, d, ax, az, S.dropKm + 4);
    if (!s || len2(s.ax - ax, s.az - az) / 1000 > S.activeKm) return;
    this.startSite(d, s.ax, s.az);
  }

  private startSite(d: BiomeFiestaDef, ax: number, az: number): Fiesta | string {
    const r = this.fiestas.create({ ax, az, name: d.name, fixed: true, site: d.key, count: d.count, palette: d.palette, mode: d.mode, giant: d.giant, special: d.special });
    if (typeof r !== 'string' && this.ascendKey === d.key) {
      this.ascendKey = '';
      if (r.mode === 'ascend') this.fiestas.ascendNow(r);
    }
    return r;
  }

  /** Arrived at (or asked for) a biome site: its fiesta now, a dawn one lifts off at once. */
  goSite(d: BiomeFiestaDef): void {
    const f = this.fiestas.list.find((q) => q.site === d.key);
    if (f) {
      if (f.mode === 'ascend' && f.waveUp < 0) this.fiestas.ascendNow(f);
      return;
    }
    this.ascendKey = d.key;
    this.ascendT = 40;
    const off = this.ctx.origin.offset;
    const cam = this.ctx.engine.camera.position;
    const s = fiestaSite(this.ctx, d, cam.x + off.x, cam.z + off.z, SCFG.sites.dropKm + 4);
    if (s) this.startSite(d, s.ax, s.az);
  }

  dispose(): void {
    for (const o of this.offs) o();
    this.offs.length = 0;
    this.fiestas.sound = null;
    this.sound.dispose();
    this.fiestas.dispose();
    this.shows.dispose();
    this.ctx.tasks.cancel(NAME);
  }

  report(r: string): void {
    this.ctx.events.emit('toast', { text: r.startsWith('error') ? `⚠ ${r.slice(7)}` : r.split(' · ')[0], ms: 2400 });
  }
}

let sys: SkyShowFeature | null = null;
registerFeature({ name: NAME, ids: ['Y14'], slot: 'postVehicle', order: 5, create: (ctx) => (sys = new SkyShowFeature(ctx)) });

// ───────────────────────────── target phrases ─────────────────────────────
/** Where the crosshair points (LOCAL): the camera ray (3 km), else the ground 400 m ahead. */
export function crosshair(ctx: GameContext, out: THREE.Vector3): void {
  const cam = ctx.engine.camera;
  cam.getWorldDirection(_f);
  _o.copy(cam.position);
  if (designate(ctx, _o, _f, 3000, _des)) {
    out.copy(_des.p);
    return;
  }
  const h = len2(_f.x, _f.z) || 1;
  out.set(_o.x + (_f.x / h) * 400, 0, _o.z + (_f.z / h) * 400);
  out.y = surfaceAt(ctx, out.x, out.z);
}

export interface Where {
  ax: number;
  az: number;
  name: string;
}

/** here | me | at x z | a place name → ABSOLUTE point. `fallback` when no words. */
export function whereOf(ctx: GameContext, words: string[], fallback: () => Where | null): Where | string {
  const off = ctx.origin.offset;
  if (!words.length) {
    const f = fallback();
    if (f) return f;
  }
  const w0 = words[0] ?? 'here';
  if (w0 === 'here' || w0 === 'crosshair' || w0 === 'there') {
    crosshair(ctx, _v);
    return { ax: _v.x + off.x, az: _v.z + off.z, name: 'the crosshair' };
  }
  if (w0 === 'me' || w0 === 'player') {
    if (!playerAt(ctx, _v)) return 'error: no player position';
    return { ax: _v.x + off.x, az: _v.z + off.z, name: 'you' };
  }
  const a = parseFloat(words[0]), b = parseFloat(words[1] ?? '');
  if (Number.isFinite(a) && Number.isFinite(b)) return { ax: a, az: b, name: `${Math.round(a)} ${Math.round(b)}` };
  for (let n = words.length; n >= 1; n--) {
    const t = ctx.commands.findTarget(words.slice(0, n));
    if (t) return { ax: t.x, az: t.z, name: t.name };
  }
  return `error: no place "${words.join(' ')}" (here | me | at x z | a place name)`;
}

// ───────────────────────────── balloons commands ─────────────────────────────
function fiestaNear(ctx: GameContext): Fiesta | null {
  if (!sys) return null;
  const off = ctx.origin.offset;
  const cam = ctx.engine.camera.position;
  return sys.fiestas.nearest(cam.x + off.x, cam.z + off.z);
}

function specialOf(w: string): SpecialKind | 'none' | null {
  if (w === 'cow' || w === 'moo' || w === 'moomoo') return 'cow';
  if (w === 'whale' || w === 'bigblue' || w === 'blue') return 'whale';
  if (w === 'teapot' || w === 'tea') return 'teapot';
  if (w === 'hotdog' || w === 'dog' || w === 'hot-dog') return 'hotdog';
  if (w === 'none' || w === 'nospecial') return 'none';
  return null;
}

function describe(f: Fiesta): string {
  const s = sys!.fiestas.stats(f);
  const sp = f.balloons.filter((b) => b.special).map((b) => SPECIAL_LABEL[b.special!]);
  return `🎈 ${f.name}: ${f.balloons.length} balloons (${f.mode === 'glow' ? 'night glow, tethered' : 'dawn ascension'}, ${f.palette}${f.giant ? ', GIANT ×3' : ''}${sp.length ? `, with ${sp.join(', ')}` : ''}) at ${Math.round(f.cx)} ${Math.round(f.cz)} · t ${Math.round(f.t)} s · ${s.waves} waves · airborne ${s.airborne} · drift headings ${s.headings} · burning ${s.burning} · pierced ${s.pierced} · wrecks ${s.wrecks} · hits ${f.hits} · fires ${f.fires}`;
}

function balloonsCmd(args: string[], ctx: GameContext): string {
  if (!sys) return 'error: sky shows are off';
  const F = sys.fiestas;
  const sub = (args[0] ?? '').toLowerCase();
  if (sub === 'ascend' || sub === 'launch' || sub === 'glow' || sub === 'night') {
    const f = fiestaNear(ctx);
    if (!f) return 'error: no fiesta (fiesta here / teleport fiesta)';
    if (sub === 'glow' || sub === 'night') {
      F.restart(f, 'glow');
      return `🎈 ${f.name}: night glow · ${f.balloons.length} balloons tethered, burners pulsing together every ${SCFG.balloons.pulseS} s`;
    }
    F.ascendNow(f);
    return `🎈 ${f.name}: mass ascension · inflated in ≈ 12 s, ${Math.ceil(f.balloons.length / SCFG.balloons.waveSize)} waves lift off from 15 s, one every ${SCFG.balloons.waveGap} s`;
  }
  if (sub === 'clear' || sub === 'remove' || sub === 'off') {
    let n = 0;
    for (const f of F.list.slice()) {
      if (f.fixed) {
        F.restart(f);
        continue;
      }
      F.remove(f);
      n++;
    }
    return `🎈 ${n} fiesta(s) packed away (the fixed site restarts)`;
  }
  if (sub === 'sites' || sub === 'go' || sub === 'tp') return sitesCmd(sub, args.slice(1), ctx);
  if (sub === 'log' || sub === 'status' || sub === 'info' || sub === 'list') {
    if (!F.list.length) return 'no fiesta running · fiesta here | teleport fiesta';
    return F.list.map(describe).join('\n');
  }
  // balloons [here|fiesta|me|at x z|place] [count n] [special k] [glow|ascend] [giant] [neon|violet|classic]
  let count: number | undefined;
  let special: SpecialKind | 'none' | null = null;
  let mode: FiestaMode | undefined;
  let giant = false;
  let palette: Palette | undefined;
  const words: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const k = args[i].toLowerCase();
    if (k === 'at' || k === 'on' || k === 'over' || k === 'nearest') continue;
    if (k === 'count' || k === 'n') {
      const v = parseInt(args[i + 1] ?? '', 10);
      if (!Number.isFinite(v)) return 'error: count needs a number';
      count = v;
      i++;
      continue;
    }
    if (k === 'special') {
      const s = specialOf((args[i + 1] ?? '').toLowerCase());
      if (!s) return `error: special ${SPECIALS.join('|')}|none`;
      special = s;
      i++;
      continue;
    }
    const s = specialOf(k);
    if (s && s !== 'none') {
      special = s;
      continue;
    }
    if (k === 'glow' || k === 'night') {
      mode = 'glow';
      continue;
    }
    if (k === 'ascend' || k === 'dawn') {
      mode = 'ascend';
      continue;
    }
    if (k === 'giant' || k === 'giants') {
      giant = true;
      continue;
    }
    if (k === 'neon' || k === 'violet' || k === 'classic' || k === 'synth') {
      palette = k;
      continue;
    }
    if (k === 'fiesta' || k === 'site' || k === 'sunrise') {
      const f = F.list.find((q) => q.site === 'sunrise');
      if (f && !count && !special && !giant && !palette) {
        if (mode) F.restart(f, mode);
        return describe(f);
      }
      const B = SCFG.balloons;
      words.push(String(B.siteAx), String(B.siteAz));
      continue;
    }
    words.push(k);
  }
  const w = whereOf(ctx, words, () => null);
  if (typeof w === 'string') return w;
  const r = F.create({ ax: w.ax, az: w.az, name: giant ? "Giant's Fiesta" : palette === 'neon' || palette === 'synth' ? 'Neon night fiesta' : `Balloon fiesta at ${w.name}`, count, special, mode, palette: palette ?? (giant ? 'classic' : undefined), giant });
  if (typeof r === 'string') return r;
  return describe(r);
}

/** fiesta sites (the W03 biome sites, nearest of each) · fiesta go valley|violet|giants|neon|sunrise. */
function sitesCmd(sub: string, words: string[], ctx: GameContext): string {
  if (!sys) return 'error: sky shows are off';
  const off = ctx.origin.offset;
  const cam = ctx.engine.camera.position;
  const ax = cam.x + off.x, az = cam.z + off.z;
  if (sub === 'sites') {
    const lines = [`🎈 Sunrise Balloon Fiesta (farmland, ring 0) · ${Math.round(len2(SCFG.balloons.siteAx - ax, SCFG.balloons.siteAz - az) / 100) / 10} km · fiesta go sunrise`];
    for (const d of BIOME_FIESTAS) {
      const s = fiestaSite(ctx, d, ax, az);
      lines.push(s ? `${d.icon} ${d.name} (${d.count} balloons, ${d.palette}${d.mode === 'glow' ? ', glowing' : ''}${d.giant ? ', ×3' : ''}, ring ${s.ring}) at ${Math.round(s.ax)} ${Math.round(s.az)} · ${Math.round(len2(s.ax - ax, s.az - az) / 100) / 10} km · fiesta go ${d.key}` : `${d.icon} ${d.name}: no ${d.biomes.join(' / ')} biome found`);
    }
    return lines.join('\n');
  }
  const w = (words[0] ?? '').toLowerCase();
  if (!w || w === 'sunrise' || w === 'farmland' || w === 'fiesta') return ctx.commands.exec('teleport skyshow.fiesta');
  const d = defOf(w);
  if (!d) return `error: fiesta go ${BIOME_FIESTAS.map((q) => q.key).join('|')}|sunrise`;
  const s = fiestaSite(ctx, d, ax, az);
  if (!s) return `error: no ${d.biomes.join(' / ')} biome found`;
  const r = ctx.commands.exec(`teleport at ${Math.round(s.tx)} ${Math.round(s.tz)} heading ${s.heading}`);
  if (r.startsWith('error')) return r;
  sys.goSite(d);
  return `${d.icon} ${d.name}: ${d.count} balloons (${d.mode === 'glow' ? 'glowing, tethered' : 'lifting off'}) 300 m ahead · ${r.split(' · ')[0]}`;
}

function fireCmd(sub: string, ctx: GameContext): string {
  if (!sys) return 'error: sky shows are off';
  const off = ctx.origin.offset;
  if (!playerAt(ctx, _v)) _v.copy(ctx.engine.camera.position);
  const n = sys.fiestas.nearestBalloon(_v.x + off.x, _v.y, _v.z + off.z);
  if (!n) return 'error: no fiesta balloon to light (fiesta here)';
  if (sub === 'pierce' || sub === 'tear') {
    sys.fiestas.hit(n.f, n.b, 'pierce', _o.set(0, 0, 0));
    return `🎈 tore balloon #${n.b.i} of ${n.f.name}`;
  }
  sys.fiestas.ignite(n.f, n.b);
  return `🔥 balloon #${n.b.i} of ${n.f.name} is burning · the fire jumps to envelopes within ${SCFG.balloons.fireJump} m after 2–4 s`;
}

// `balloons` / `balloon` belong to the farmland's balloon morning (T3): its handler hands the fiesta words to `fiesta`
registerAgentCommand(
  'fiesta',
  (args, _raw, ctx) => {
    const sub = (args[0] ?? '').toLowerCase();
    if (sub === 'fire' || sub === 'ignite' || sub === 'burn' || sub === 'pierce' || sub === 'tear') return fireCmd(sub, ctx);
    return balloonsCmd(args, ctx);
  },
  'fiesta [here | me | site | at x z | place] [count n] [special cow|whale|teapot|hotdog|none] [glow|ascend] [giant] [neon|violet] · ' +
    'fiesta ascend (the nearest fiesta lifts off: inflated in ≈ 12 s, waves of 10 every 20 s) · fiesta glow (night glow field, tethered) · ' +
    'fiesta fire nearest · fiesta tear nearest · fiesta log · fiesta clear · fiesta sites · fiesta go valley|violet|giants|neon|sunrise — Y14: a fiesta of 60 / 40 / 24 hot-air balloons (high / medium / low) ' +
    'on a launch field; they drift with the wind, turned 35° per 1000 m (heights go different ways). Fly through them: envelopes tear and fall, ' +
    'burning ones set their neighbours on fire, an envelope over an engine intake = that engine explodes. `balloons ascend|glow|here|fiesta|log` and ' +
    '`balloon fire nearest` reach it too. Biome sites (start by themselves within 14 km): Alpine Valley (30, dawn), Violet Lantern (24 glowing), ' +
    "Giant's Fiesta (titan trees: envelopes ×3, all four specials), Neon Night (30, synth pink glow). Sound: burner roar, ripping nylon, whoomphs, cheers and screams.",
  { feature: NAME, aliases: ['skyballoons', 'balloonfiesta'] },
);

// ───────────────────────────── air show commands ─────────────────────────────
/** The city beach show: centre over the water, the crowd on the beach (north of it). */
const BEACH = { ax: 0, az: 640, sx: 0, sz: -1 };

function teamOf(w: string): TeamKind | null {
  if (w === 'daisy' || w === 'daisychain' || w === 'props' || w === 'prop' || w === 'trainers') return 'daisy';
  if (w === 'sunburst' || w === 'sunburstnine' || w === 'nine' || w === 'jets' || w === 'vipers' || w === 'viper') return 'sunburst';
  return null;
}

function manOf(w: string): ManName | 'all' | null {
  if (w === 'all' || w === 'program' || w === 'full') return 'all';
  if (w === 'bombburst' || w === 'bomb-burst' || w === 'burst' || w === 'bomb') return 'bombburst';
  if (w === 'wall' || w === 'pyro' || w === 'fire') return 'finale';
  if (w === 'barrel' || w === 'barrelroll') return 'roll';
  return (MAN_NAMES as readonly string[]).includes(w) ? (w as ManName) : null;
}

function teamLine(t: Team): string {
  const S = sys!.shows;
  return `🛩 ${t.name} (#${t.id}, ${t.kind === 'daisy' ? 'prop trainers' : 'Viper jets'}): ${S.flying(t)} flying, ${t.lostN} lost · now: ${S.manName(t)}${t.only ? ` (repeating ${MAN_LABEL[t.only]})` : ''} · t ${Math.round(t.t)} s · break-aways ${t.breaks}${t.reformedIn >= 0 ? ` (last re-formed in ${t.reformedIn} s)` : ''} · lead #${S.leadId(t)} · centre ${Math.round(t.cx)} ${Math.round(t.cz)}`;
}

function airshowCmd(args: string[], ctx: GameContext): string {
  if (!sys) return 'error: sky shows are off';
  const S = sys.shows;
  const sub = (args[0] ?? '').toLowerCase();
  if (sub === 'join') return S.join();
  if (sub === 'leave') {
    if (!S.joined) return 'not in a formation';
    S.leave(false);
    return '🛩 left the formation';
  }
  if (sub === 'stop' || sub === 'clear' || sub === 'cancel' || sub === 'off') {
    const n = S.teams.length;
    for (const t of S.teams.slice()) S.remove(t);
    return `🛩 ${n} team(s) landed (wreckage stays)`;
  }
  if (sub === 'log' || sub === 'status' || sub === 'info') {
    if (!S.teams.length) return 'no air show flying · airshow sunburst beach | airshow daisy here';
    return S.teams.map(teamLine).join('\n') + (S.joined ? ` · you fly with ${S.joined.name}` : '') + ` · worst slot error ${Math.round(S.slotErr * 10) / 10} m`;
  }
  if (sub === 'watch') {
    const t = S.nearest();
    if (!t) return 'error: no air show flying';
    const id = S.leadId(t);
    if (ctx.game.mode === 'plane' && ctx.planes.active && id >= 0) return ctx.commands.exec(`watch ${id}`);
    // on the ground: to the grandstand, facing the show line
    const W = SCFG.airshow.crowdW * (t.v / 140) + 50;
    return ctx.commands.exec(`teleport at ${Math.round(t.cx + t.sx * W)} ${Math.round(t.cz + t.sz * W)} heading ${Math.round(headingOf(-t.sx, -t.sz))}`);
  }
  if (sub === 'show' || sub === 'do' || sub === 'fly') {
    const m = manOf((args[1] ?? '').toLowerCase());
    if (!m) return `error: airshow show ${MAN_NAMES.join('|')}|all`;
    const t = S.nearest();
    if (!t) return 'error: no air show flying (airshow daisy here)';
    S.show(t, m);
    return m === 'all' ? `🛩 ${t.name}: the full program` : `🛩 ${t.name}: ${MAN_LABEL[m]} next (repeating; airshow show all for the program)`;
  }
  // airshow [daisy|sunburst] [beach | here | me | at x z | place] [show name]
  let kind: TeamKind = 'sunburst';
  let only: ManName | null = null;
  const words: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const k = args[i].toLowerCase();
    const tk = teamOf(k);
    if (tk) {
      kind = tk;
      continue;
    }
    if (k === 'show' || k === 'only') {
      const m = manOf((args[i + 1] ?? '').toLowerCase());
      if (!m) return `error: show ${MAN_NAMES.join('|')}|all`;
      only = m === 'all' ? null : m;
      i++;
      continue;
    }
    if (k === 'at' || k === 'over' || k === 'on') continue;
    words.push(k);
  }
  const off = ctx.origin.offset;
  let cx = BEACH.ax, cz = BEACH.az, sx = BEACH.sx, sz = BEACH.sz;
  let where = 'the city beach';
  if (words.length && words[0] !== 'beach' && words[0] !== 'city') {
    const cam = ctx.engine.camera.position;
    if (words[0] === 'me' || words[0] === 'player') {
      // the show line 600 m ahead of you, the crowd side = you
      if (!playerAt(ctx, _v)) return 'error: no player position';
      ctx.engine.camera.getWorldDirection(_f);
      const h = len2(_f.x, _f.z) || 1;
      cx = _v.x + off.x + (_f.x / h) * 600;
      cz = _v.z + off.z + (_f.z / h) * 600;
      where = 'in front of you';
    } else {
      const w = whereOf(ctx, words, () => null);
      if (typeof w === 'string') return w;
      cx = w.ax;
      cz = w.az;
      where = w.name;
    }
    sx = cam.x + off.x - cx;
    sz = cam.z + off.z - cz;
    if (len2(sx, sz) < 5) {
      sx = 0;
      sz = -1;
    }
  }
  const r = S.create(kind, cx, cz, sx, sz, undefined, only);
  if (typeof r === 'string') return r;
  return `🛩 ${TEAM_LABEL[kind]}: ${kind === 'daisy' ? '5 prop trainers' : '9 Viper jets'} over ${where} · ${only ? `repeating ${MAN_LABEL[only]}` : 'program: diamond, arrow, loop, barrel roll, heart + arrow, bomb-burst, mirror, opposition, finale wall of fire'} · hold behind the lead 3 s to JOIN`;
}

registerAgentCommand(
  'airshow',
  (args, _raw, ctx) => airshowCmd(args, ctx),
  'airshow [daisy|sunburst] [beach | here | me | at x z | place] [show diamond|arrow|loop|roll|heart|bombburst|mirror|opposition|finale|all] · ' +
    'airshow join | leave | show <name> | watch | log | stop — Y14: an aerobatic team (Daisy Chain = 5 prop trainers, Sunburst Nine = 9 Viper jets) ' +
    'flies a 6–7 min display over the show line with coloured smoke, the crowd on the near side (you / the beach). Ram one: it breaks up, the rest ' +
    'break away and re-form without it. JOIN: hold within 150 m behind the lead on its heading for 3 s (or airshow join): your plane holds the ' +
    'left-wing slot, smoke on; a hard stick input leaves.',
  { feature: NAME, aliases: ['airshows'] },
);

registerAgentCommand(
  'pyro',
  (_args, _raw, ctx) => {
    if (!sys) return 'error: sky shows are off';
    const S = sys.shows;
    const t = S.nearest();
    const off = ctx.origin.offset;
    const L = SCFG.airshow.pyroLen / 2;
    if (t) {
      const W = -110 * (t.v / 140);
      const n = S.pyro.wall(t.cx - t.ax * L + t.sx * W, t.cz - t.az * L + t.sz * W, t.cx + t.ax * L + t.sx * W, t.cz + t.az * L + t.sz * W);
      return `🔥 wall of fire: ${n} blasts along ${SCFG.airshow.pyroLen} m of ${t.name}'s show line`;
    }
    crosshair(ctx, _v);
    ctx.engine.camera.getWorldDirection(_f);
    const h = len2(_f.x, _f.z) || 1;
    const rx = -_f.z / h, rz = _f.x / h;
    const n = S.pyro.wall(_v.x + off.x - rx * L, _v.z + off.z - rz * L, _v.x + off.x + rx * L, _v.z + off.z + rz * L);
    return `🔥 wall of fire: ${n} blasts across the crosshair (${SCFG.airshow.pyroLen} m)`;
  },
  'pyro · a 400 m wall of fire (20 blasts radius 18, 0.12 s apart) along the nearest air show line, else across the crosshair (Y14)',
  { feature: NAME },
);

registerAgentState(NAME, () => {
  if (!sys) return null;
  const F = sys.fiestas;
  return {
    fiestas: F.list.map((f) => {
      const s = F.stats(f);
      return { name: f.name, n: f.balloons.length, mode: f.mode, t: Math.round(f.t), ...s, hits: f.hits, fires: f.fires };
    }),
    pierced: F.pierced, burned: F.burned, ingested: F.ingested, tanks: F.tanks,
    shows: sys.shows.state(),
    sites: F.list.filter((f) => f.site).map((f) => f.site),
    sound: sys.sound.stats,
  };
});

// ───────────────────────────── places / spawn / god / codex ─────────────────────────────
registerPlace({
  id: 'skyshow.fiesta', name: 'Sunrise Balloon Fiesta', icon: '🎈', category: 'site', feature: NAME,
  ax: SCFG.balloons.siteAx, az: SCFG.balloons.siteAz + 420, ring: 0, yaw: 0,
  blurb: 'Sixty hot-air balloons on a farm meadow (and a 40 m cow). Dawn: mass ascension. Night: a glow field.',
});

// W03 biome fiesta sites: the nearest of each (Teleport → Sites)
registerPlace((ctx: GameContext) => (sys ? fiestaPlaces(ctx, NAME) : []));

const gctx = () => sys?.ctx ?? null;
const say = (r: string) => sys?.report(r);

registerSpawnable({
  id: 'skyshow.fiesta', name: 'Balloon fiesta', icon: '🎈', group: 'Sky show', feature: NAME, footprint: 300, cost: { bodies: 0, draws: 4 },
  spawn: (at, ctx) => {
    if (!sys) return null;
    const off = ctx.origin.offset;
    const r = sys.fiestas.create({ ax: at.position.x + off.x, az: at.position.z + off.z, name: 'Balloon fiesta' });
    if (typeof r === 'string') {
      say(r);
      return null;
    }
    // spawned in the day: straight into the ascension (the show starts now)
    if (r.mode === 'ascend') sys.fiestas.ascendNow(r);
    const p = new THREE.Vector3();
    return {
      get alive() {
        return !r.over;
      },
      get position() {
        const o = ctx.origin.offset;
        return r.over ? null : p.set(r.cx - o.x, r.gy, r.cz - o.z);
      },
      despawn: () => sys?.fiestas.remove(r),
    };
  },
});

registerSpawnable({
  id: 'skyshow.glowfield', name: 'Night glow field', icon: '🏮', group: 'Sky show', feature: NAME, footprint: 200, cost: { bodies: 0, draws: 4 },
  spawn: (at, ctx) => {
    if (!sys) return null;
    const off = ctx.origin.offset;
    const r = sys.fiestas.create({ ax: at.position.x + off.x, az: at.position.z + off.z, name: 'Glow field', mode: 'glow' });
    if (typeof r === 'string') {
      say(r);
      return null;
    }
    const p = new THREE.Vector3();
    return {
      get alive() {
        return !r.over;
      },
      get position() {
        const o = ctx.origin.offset;
        return r.over ? null : p.set(r.cx - o.x, r.gy, r.cz - o.z);
      },
      despawn: () => sys?.fiestas.remove(r),
    };
  },
});

registerGodItem({
  id: 'skyshow.fiesta', tab: 'chaos', section: 'Sky show', label: 'Balloon fiesta at the crosshair', icon: '🎈', feature: NAME, kind: 'button',
  onPress: () => {
    const ctx = gctx();
    if (ctx) say(ctx.commands.exec('fiesta here'));
  },
  command: 'fiesta here',
});
registerGodItem({
  id: 'skyshow.ascend', tab: 'chaos', section: 'Sky show', label: 'Mass ascension (nearest fiesta)', icon: '⬆', feature: NAME, kind: 'button',
  onPress: () => {
    const ctx = gctx();
    if (ctx) say(ctx.commands.exec('fiesta ascend'));
  },
  command: 'fiesta ascend',
});
registerGodItem({
  id: 'skyshow.glow', tab: 'chaos', section: 'Sky show', label: 'Night glow (nearest fiesta)', icon: '🏮', feature: NAME, kind: 'button',
  onPress: () => {
    const ctx = gctx();
    if (ctx) say(ctx.commands.exec('fiesta glow'));
  },
  command: 'fiesta glow',
});
registerGodItem({
  id: 'skyshow.fire', tab: 'chaos', section: 'Sky show', label: 'Light the nearest balloon', icon: '🔥', feature: NAME, kind: 'button',
  onPress: () => {
    const ctx = gctx();
    if (ctx) say(ctx.commands.exec('fiesta fire nearest'));
  },
  command: 'fiesta fire nearest',
});
registerGodItem({
  id: 'skyshow.sites', tab: 'chaos', section: 'Sky show', label: 'Go to a biome fiesta', icon: '🗺', feature: NAME, kind: 'choice',
  options: [{ value: 'sunrise', label: '🎈 Sunrise (farmland)' }, ...BIOME_FIESTAS.map((d) => ({ value: d.key, label: `${d.icon} ${d.name}` }))],
  get: () => '',
  set: (v) => {
    const ctx = gctx();
    if (ctx) say(ctx.commands.exec(`fiesta go ${v}`));
  },
  command: 'fiesta go neon',
});
registerGodItem({
  id: 'skyshow.giant', tab: 'chaos', section: 'Sky show', label: "Giant's Fiesta (envelopes ×3, four specials)", icon: '🐄', feature: NAME, kind: 'button',
  onPress: () => {
    const ctx = gctx();
    if (ctx) say(ctx.commands.exec('fiesta here giant count 24'));
  },
  command: 'fiesta here giant count 24',
});

registerPlace({
  id: 'skyshow.airshow', name: 'Air show (city beach)', icon: '🛩', category: 'site', feature: NAME,
  ax: BEACH.ax, az: BEACH.az - SCFG.airshow.crowdW - 60, ring: 0, yaw: 180,
  blurb: 'The grandstand on the city beach: Sunburst Nine fly their display over the water (it starts as you arrive).',
});

for (const kind of ['sunburst', 'daisy'] as const) {
  registerSpawnable({
    id: `skyshow.${kind}`, name: `Air show team · ${TEAM_LABEL[kind]}`, icon: kind === 'daisy' ? '🌼' : '🌞', group: 'Sky show', feature: NAME, footprint: 800,
    cost: { bodies: kind === 'daisy' ? 5 : 9, draws: kind === 'daisy' ? 6 : 10 },
    spawn: (at, ctx) => {
      if (!sys) return null;
      const off = ctx.origin.offset;
      const cam = ctx.engine.camera.position;
      const cx = at.position.x + off.x, cz = at.position.z + off.z;
      const r = sys.shows.create(kind, cx, cz, cam.x + off.x - cx || 0.01, cam.z + off.z - cz);
      if (typeof r === 'string') {
        say(r);
        return null;
      }
      const p = new THREE.Vector3();
      return {
        get alive() {
          return !r.over;
        },
        get position() {
          const o = ctx.origin.offset;
          return r.over ? null : p.set(r.cx - o.x, r.gy + 100, r.cz - o.z);
        },
        despawn: () => sys?.shows.remove(r),
      };
    },
  });
}

registerGodItem({
  id: 'skyshow.sunburst', tab: 'chaos', section: 'Sky show', label: 'Air show · Sunburst Nine at the crosshair', icon: '🌞', feature: NAME, kind: 'button',
  onPress: () => {
    const ctx = gctx();
    if (ctx) say(ctx.commands.exec('airshow sunburst here'));
  },
  command: 'airshow sunburst here',
});
registerGodItem({
  id: 'skyshow.daisy', tab: 'chaos', section: 'Sky show', label: 'Air show · Daisy Chain at the crosshair', icon: '🌼', feature: NAME, kind: 'button',
  onPress: () => {
    const ctx = gctx();
    if (ctx) say(ctx.commands.exec('airshow daisy here'));
  },
  command: 'airshow daisy here',
});
registerGodItem({
  id: 'skyshow.join', tab: 'chaos', section: 'Sky show', label: 'JOIN the nearest air show team', icon: '🛩', feature: NAME, kind: 'button',
  onPress: () => say(sys ? sys.shows.join() : 'error: sky shows are off'),
  command: 'airshow join',
});
registerGodItem({
  id: 'skyshow.pyro', tab: 'chaos', section: 'Sky show', label: 'Wall of fire (pyro)', icon: '🔥', feature: NAME, kind: 'button',
  onPress: () => {
    const ctx = gctx();
    if (ctx) say(ctx.commands.exec('pyro'));
  },
  command: 'pyro',
});
registerGodItem({
  id: 'skyshow.next', tab: 'chaos', section: 'Sky show', label: 'Next manoeuvre', icon: '🎭', feature: NAME, kind: 'choice',
  options: [{ value: 'all', label: 'Full program' }, ...MAN_NAMES.map((m) => ({ value: m, label: MAN_LABEL[m] }))],
  get: () => sys?.shows.nearest()?.only ?? 'all',
  set: (v) => {
    const ctx = gctx();
    if (ctx) say(ctx.commands.exec(`airshow show ${v}`));
  },
  command: 'airshow show heart',
});

// N map → the team card (any member of a team) → JOIN
registerMapAction({
  id: 'skyshow.join', label: (t) => `JOIN ${sys?.shows.teamOfPlane(parseInt(t.id ?? '', 10))?.name ?? 'the team'}`, icon: '🛩', targets: ['plane'], feature: NAME,
  when: (t, ctx) => !!sys?.shows.teamOfPlane(parseInt(t.id ?? '', 10)) && ctx.game.mode === 'plane' && ctx.planes.active,
  run: (t) => (sys ? sys.shows.join(sys.shows.teamOfPlane(parseInt(t.id ?? '', 10))) : 'error: sky shows are off'),
  toast: 'all', tone: 'mint', order: 20, aliases: ['join'], doc: 'fly in the left-wing slot of the air show team this plane belongs to (Y14)',
});

registerCodex({
  id: 'Y14', title: 'Sky shows', pitch: 'Balloon fiestas and aerobatic teams: fly through them, join them, or tear them out of the sky.', category: 'Air', feature: NAME,
  controls: {
    pc: 'Tab → Teleport → "Sunrise Balloon Fiesta" / "Air show (city beach)" / the biome fiestas (Alpine Valley, Violet Lantern, Giant\'s, Neon Night) · Tab → Spawn → Sky show (fiesta, glow field, air show team) · Tab → Chaos → Sky show · fly any plane through them · hold within 150 m behind the lead for 3 s to JOIN (stick hard to leave)',
    pad: 'GOD → Teleport / Spawn / Chaos → Sky show · fly into them · hold behind the lead 3 s = JOIN, or the JOIN chip',
    phone: '☰ GOD → Chaos → Sky show (or Spawn → Sky show) · a JOIN chip appears in the top bar near a team lead',
  },
  tryIt: 'dawn; weather clear; teleport fiesta; fiesta ascend; wait 40; fly jumbo target fiesta from e agl 250 in 18; cam chase',
});
