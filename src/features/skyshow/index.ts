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
import { playerAt, surfaceAt } from '../airstrikes/util';
import { len2 } from '../../core/math';
import { SCFG } from './config';
import { Fiestas, type Fiesta, type FiestaMode, type Palette } from './balloons/Fiesta';
import { SPECIAL_LABEL, SPECIALS, type SpecialKind } from './balloons/BalloonMesh';
import { AirShows } from './airshow/Team';

const NAME = 'skyshow';

export interface SkyShowApi {
  readonly fiestas: Fiestas;
  readonly shows: AirShows;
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
  private offs: (() => void)[] = [];
  private siteT = 0;
  private pid = -1;

  constructor(readonly ctx: GameContext) {
    this.fiestas = new Fiestas(ctx);
    this.shows = new AirShows(ctx);
  }

  init(): void {
    const { ctx } = this;
    const C = SCFG.balloons.count;
    this.fiestas.init(Math.max(C.high, C.medium, C.low) * 2 + 20);
    this.shows.init();
    this.offs.push(
      // R: balloons and teams back to their schedule (wrecks clear with the breakup system)
      ctx.events.on('carReset', () => {
        for (const f of this.fiestas.list) this.fiestas.restart(f);
        this.shows.resetAll();
      }),
      ctx.events.on('physicsBudget.cleanup', () => {
        for (const f of this.fiestas.list) this.fiestas.restart(f);
      }),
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
    this.siteT -= dt;
    if (this.siteT <= 0) {
      this.siteT = 1;
      this.fixedSite();
    }
    this.fiestas.update(dt, this.ctx.engine.realDt);
    this.shows.update(dt);
  }

  uiUpdate(realDt: number): void {
    this.shows.uiUpdate(realDt);
  }

  /** The fixed fiesta site runs while the camera is near it (W03 sites will add more). */
  private fixedSite(): void {
    const B = SCFG.balloons;
    const off = this.ctx.origin.offset;
    const cam = this.ctx.engine.camera.position;
    const d = len2(cam.x + off.x - B.siteAx, cam.z + off.z - B.siteAz) / 1000;
    const f = this.fiestas.list.find((q) => q.fixed);
    if (!f && d < B.activeKm) this.fiestas.create({ ax: B.siteAx, az: B.siteAz, name: 'Sunrise Balloon Fiesta', fixed: true, special: 'cow' });
    else if (f && d > B.dropKm) this.fiestas.remove(f);
  }

  dispose(): void {
    for (const o of this.offs) o();
    this.offs.length = 0;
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
    if (k === 'neon' || k === 'violet' || k === 'classic') {
      palette = k;
      continue;
    }
    if (k === 'fiesta' || k === 'site' || k === 'sunrise') {
      const f = F.list.find((q) => q.fixed);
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
  const r = F.create({ ax: w.ax, az: w.az, name: giant ? "Giant's Fiesta" : palette === 'neon' ? 'Neon night fiesta' : `Balloon fiesta at ${w.name}`, count, special, mode, palette: palette ?? (giant ? 'classic' : undefined), giant });
  if (typeof r === 'string') return r;
  return describe(r);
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
    'fiesta fire nearest · fiesta tear nearest · fiesta log · fiesta clear — Y14: a fiesta of 60 / 40 / 24 hot-air balloons (high / medium / low) ' +
    'on a launch field; they drift with the wind, turned 35° per 1000 m (heights go different ways). Fly through them: envelopes tear and fall, ' +
    'burning ones set their neighbours on fire, an envelope over an engine intake = that engine explodes. `balloons ascend|glow|here|fiesta|log` and ' +
    '`balloon fire nearest` reach it too.',
  { feature: NAME, aliases: ['skyballoons', 'balloonfiesta'] },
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
  };
});

// ───────────────────────────── places / spawn / god / codex ─────────────────────────────
registerPlace({
  id: 'skyshow.fiesta', name: 'Sunrise Balloon Fiesta', icon: '🎈', category: 'site', feature: NAME,
  ax: SCFG.balloons.siteAx, az: SCFG.balloons.siteAz + 420, ring: 0, yaw: 0,
  blurb: 'Sixty hot-air balloons on a farm meadow (and a 40 m cow). Dawn: mass ascension. Night: a glow field.',
});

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
  id: 'skyshow.giant', tab: 'chaos', section: 'Sky show', label: "Giant's Fiesta (envelopes ×3, four specials)", icon: '🐄', feature: NAME, kind: 'button',
  onPress: () => {
    const ctx = gctx();
    if (ctx) say(ctx.commands.exec('fiesta here giant count 24'));
  },
  command: 'fiesta here giant count 24',
});

registerCodex({
  id: 'Y14', title: 'Sky shows', pitch: 'Balloon fiestas and aerobatic teams: fly through them, join them, or tear them out of the sky.', category: 'Air', feature: NAME,
  controls: {
    pc: 'Tab → Teleport → "Sunrise Balloon Fiesta" / "Air show (city beach)" · Tab → Spawn → Sky show (fiesta, glow field, air show team) · Tab → Chaos → Sky show · fly any plane through them · hold within 150 m behind the lead for 3 s to JOIN (stick hard to leave)',
    pad: 'GOD → Teleport / Spawn / Chaos → Sky show · fly into them · hold behind the lead 3 s = JOIN, or the JOIN chip',
    phone: '☰ GOD → Chaos → Sky show (or Spawn → Sky show) · a JOIN chip appears in the top bar near a team lead',
  },
  tryIt: 'dawn; weather clear; teleport fiesta; fiesta ascend; wait 40; fly jumbo target fiesta from e agl 250 in 18; cam chase',
});
