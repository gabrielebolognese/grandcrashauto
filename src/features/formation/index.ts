/**
 * Y11 · JUMBO FORMATION (T7). Pick a target: twenty jumbos appear on the horizon in perfect formation (wall, V, line
 * abreast, column, diamond), landing lights blazing, and fly straight at it; 2 km out they break into individual dives
 * and hit one after another. Or LEAD IT: board the leader and the rest fly as your wingmen.
 *  - shapes.ts / Follower.ts: the SHARED formation module (pure slot tables; the follower ctrl + pose history), for
 *    SH04 / Y14 too.  JumboFormation.ts: the formations.  FormationCam.ts: the cinematic.
 *  - God menu Chaos → Spectacle, Spawn → Spectacle "Jumbo formation", video maker `formation …` / `formationcam` /
 *    `formation lead` / `formation cancel`, `gca.json().features.formation`.
 */
import * as THREE from 'three';
import type { GameContext, HudButtonHandle } from '../../game/contracts';
import { registerFeature, type FeatureSystem } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerSpawnable } from '../../game/registry';
import type { MapPoint } from '../../ui/map/pick';
import { designate, type Designation } from '../airstrikes/Designator';
import { playerAt, surfaceAt } from '../airstrikes/util';
import { len2 } from '../../core/math';
import { FCFG } from './config';
import { FORMATION_SHAPES, SHAPE_LABEL, shapeOf, type FormationShape } from './shapes';
import { JumboFormations, type FormationOpts, type FormationType } from './JumboFormation';
import { FormationCam } from './FormationCam';

const NAME = 'formation';

export interface FormationApi {
  /** Call a formation (ABSOLUTE target). Report text ("error: …"). */
  call(o: FormationOpts): string;
  /** Board the leader of the newest formation: you lead the rest. */
  lead(): string;
  cancel(): number;
  camOn: boolean;
  /** T2 hook (FR-0016): sky-plane ids of the newest formation still flying; `pending` = called, not all in the sky yet. */
  flying(): number[];
  readonly pending: boolean;
}

declare module '../../game/features' {
  interface FeatureMap {
    formation: FormationApi;
  }
}

interface Saved {
  cam: boolean;
  shape: FormationShape;
  type: FormationType;
  count: number;
}

const TYPES: readonly FormationType[] = ['jumbo', 'airliner', 'mix', 'jets'];
const TYPE_LABEL: Record<FormationType, string> = { jumbo: 'Jumbo jets', airliner: 'Airliners', mix: 'Jumbos + airliners', jets: 'Fighter jets' };

const _v = new THREE.Vector3();
const _f = new THREE.Vector3();
const _o = new THREE.Vector3();
const _des: Designation = { p: new THREE.Vector3(), n: new THREE.Vector3(0, 1, 0), roof: false };

class FormationFeature implements FeatureSystem, FormationApi {
  readonly name = NAME;
  readonly sys: JumboFormations;
  readonly cam: FormationCam;
  save: { readonly data: Saved; update(fn: (d: Saved) => void): void } | null = null;
  private chip: HudButtonHandle | null = null;
  private leadBtn: HudButtonHandle | null = null;
  private offs: (() => void)[] = [];

  constructor(readonly ctx: GameContext) {
    this.sys = new JumboFormations(ctx);
    this.cam = new FormationCam(ctx, this.sys);
    this.sys.onEvent = (k, f) => this.cam.event(k, f);
    // 🎬 FORMATION CAM chip (top bar) while a formation flies
    this.chip = ctx.ui.addButton({
      id: 'formation.cam', slot: 'chip', label: 'FORMATION CAM', icon: '🎬', modes: 'all', priority: 7,
      visible: () => this.sys.active > 0 || this.cam.active, active: () => this.cam.active, onPress: () => this.toggleCam(),
    });
    // LEAD IT (context slot): board the leader while the formation is still in formation
    this.leadBtn = ctx.ui.addButton({
      id: 'formation.lead', slot: 'context', label: 'LEAD IT', icon: '✈', modes: 'all', priority: 6,
      visible: () => !!this.sys.leadable(), onPress: () => this.report(this.lead()),
    });
  }

  init(): void {
    const { ctx } = this;
    this.save = ctx.save.feature<Saved>(NAME, { cam: true, shape: 'wall', type: 'jumbo', count: 0 });
    FCFG.cam.on = this.save.data.cam !== false;
    this.sys.init();
    this.offs.push(
      // Reset (R) ends the cinematic; the formation flies on
      ctx.events.on('carReset', () => this.cam.stop()),
      ctx.events.on('physicsBudget.cleanup', () => {
        this.cam.stop();
        this.sys.cancel(true);
      }),
    );
  }

  fixedUpdate(dt: number): void {
    if (this.ctx.game.state !== 'driving') return;
    this.sys.fixedUpdate(dt);
  }

  update(dt: number): void {
    this.sys.update(dt);
  }

  dispose(): void {
    for (const o of this.offs) o();
    this.offs.length = 0;
    this.cam.dispose();
    this.sys.dispose();
    this.chip?.remove();
    this.leadBtn?.remove();
    this.chip = this.leadBtn = null;
    this.ctx.tasks.cancel(NAME);
  }

  call(o: FormationOpts): string {
    return this.sys.call(o);
  }

  lead(): string {
    return this.sys.lead();
  }

  cancel(): number {
    this.cam.stop();
    return this.sys.cancel(true);
  }

  // T2 hook (FR-0016): the framing camera films exactly these
  flying(): number[] {
    const f = this.sys.last;
    return f && !f.over ? f.members.filter((m) => m.state === 1 || m.state === 2).map((m) => m.id) : [];
  }

  get pending(): boolean {
    const f = this.sys.last;
    return !!f && !f.over && f.members.some((m) => m.state === 0);
  }

  get camOn(): boolean {
    return FCFG.cam.on;
  }

  set camOn(on: boolean) {
    FCFG.cam.on = on;
    this.save?.update((d) => void (d.cam = on));
    if (!on) this.cam.stop();
    else if (this.sys.last && this.sys.last.phase !== 'lead') this.cam.start(this.sys.last);
  }

  toggleCam(): void {
    this.camOn = !FCFG.cam.on;
    this.ctx.events.emit('toast', { text: FCFG.cam.on ? '🎬 FORMATION CAM on' : '🎬 FORMATION CAM off · your camera stays yours', ms: 1300 });
  }

  report(r: string): void {
    this.ctx.events.emit('toast', { text: r.startsWith('error') ? `⚠ ${r.slice(7)}` : r.split(' · ')[0], ms: 2200 });
  }
}

let sys: FormationFeature | null = null;
registerFeature({ name: NAME, ids: ['Y11'], slot: 'postVehicle', order: 4, create: (ctx) => (sys = new FormationFeature(ctx)) });

// ───────────────────────────── target phrases ─────────────────────────────
/** Where the crosshair points (LOCAL): the camera ray (3 km), else the ground 400 m ahead. */
function crosshair(ctx: GameContext, out: THREE.Vector3): void {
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

interface Target {
  ax: number;
  az: number;
  name: string;
  me?: boolean;
  ty?: number | null;
}

/** here | me | x z | a place (findTarget's vocabulary: places, towers, nearest building…). */
function target(ctx: GameContext, words: string[]): Target | string {
  const off = ctx.origin.offset;
  const w0 = words[0];
  if (!words.length || w0 === 'here' || w0 === 'crosshair' || w0 === 'there') {
    crosshair(ctx, _v);
    return { ax: _v.x + off.x, az: _v.z + off.z, name: 'the crosshair', ty: _v.y };
  }
  if (w0 === 'me' || w0 === 'player' || w0 === 'you') {
    if (!playerAt(ctx, _v)) return 'error: no player position';
    return { ax: _v.x + off.x, az: _v.z + off.z, name: 'you', me: true };
  }
  const a = parseFloat(words[0]), b = parseFloat(words[1] ?? '');
  if (Number.isFinite(a) && Number.isFinite(b)) return { ax: a, az: b, name: `${Math.round(a)} ${Math.round(b)}` };
  for (let n = words.length; n >= 1; n--) {
    const t = ctx.commands.findTarget(words.slice(0, n));
    if (t) return { ax: t.x, az: t.z, name: t.name };
  }
  return `error: no place "${words.join(' ')}" (here | me | x z | a place name | nearest building)`;
}

function typeOf(w: string): FormationType | null {
  if (w === 'jumbo' || w === 'jumbos' || w === '747') return 'jumbo';
  if (w === 'airliner' || w === 'airliners') return 'airliner';
  if (w === 'mix' || w === 'mixed') return 'mix';
  if (w === 'jets' || w === 'jet' || w === 'fighters' || w === 'fighter' || w === 'vipers') return 'jets';
  return null;
}

function formationCmd(args: string[], ctx: GameContext): string {
  if (!sys) return 'error: formations are off';
  const S = sys.save?.data;
  let n: number | undefined = S?.count || undefined;
  let type: FormationType = S?.type ?? 'jumbo';
  let shape: FormationShape = S?.shape ?? 'wall';
  let inS: number | undefined;
  let alt: FormationOpts['alt'] = 'normal';
  let heading: number | null = null;
  let flyby = false;
  const words: string[] = [];
  let atSeen = false;
  for (let i = 0; i < args.length; i++) {
    const k = args[i].toLowerCase();
    if (k === 'at' || k === 'on' || k === 'over') {
      atSeen = true;
      continue;
    }
    if (k === 'in' || k === 'heading' || k === 'hdg') {
      const v = parseFloat(args[i + 1] ?? '');
      if (!Number.isFinite(v)) return `error: ${k} needs a number`;
      i++;
      if (k === 'in') inS = v;
      else heading = v;
      continue;
    }
    if (k === 'low' || k === 'high') {
      alt = k;
      continue;
    }
    if (k === 'flyby' || k === 'pass') {
      flyby = true;
      continue;
    }
    const t = typeOf(k);
    if (t && !atSeen) {
      type = t;
      continue;
    }
    const sh = shapeOf(k);
    if (sh && !atSeen) {
      shape = sh;
      continue;
    }
    // before `at`, a number is the count (x z targets come after `at`)
    if (!atSeen && /^\d+$/.test(k)) {
      n = parseInt(k, 10);
      continue;
    }
    words.push(k);
  }
  const t = target(ctx, words);
  if (typeof t === 'string') return t;
  return sys.call({ tx: t.ax, tz: t.az, name: t.name, me: t.me, ty: t.ty ?? null, n, type, shape, inS, alt, heading, flyby });
}

const DOC =
  'formation [n] [jumbo|airliner|mix|jets] [wall|v|line|column|diamond] at <here | me | x z | place | nearest building> [in s] [low|high] ' +
  '[heading deg] [flyby] · formation lead · formation cancel · formation log · formation — Y11: n jets (20 high / 12 medium / 8 low) appear ' +
  '≈ 8 km out on the approach with the lowest terrain (or `heading`), 600 m over the target (low 150, high 2,000), timed to arrive in `in` s ' +
  '(default 35; 430–940 km/h); 2 km out they break and dive, impacts 0.4 s apart, leader first. flyby: they pass 150 m over it (60 m over you ' +
  'for `at me`) and fly on. lead: you board the leader (mode plane), the rest hold their slots on you.';

registerAgentCommand(
  'formation',
  (args, _raw, ctx) => {
    if (!sys) return 'error: formations are off';
    const sub = (args[0] ?? '').toLowerCase();
    if (sub === 'lead' || sub === 'board') return sys.lead();
    if (sub === 'cancel' || sub === 'stop' || sub === 'abort') return `✈ ${sys.cancel()} formation(s) gone (wreckage stays)`;
    if (sub === 'cam') return ctx.commands.exec(`formationcam ${args.slice(1).join(' ')}`);
    if (sub === 'log' || sub === 'status' || sub === 'info' || !sub) {
      const f = sys.sys.last;
      if (!f) return `no formation in the air · FORMATION CAM ${sys.camOn ? 'on' : 'off'} · ${DOC}`;
      const ds = f.dist.slice().sort((a, b) => a - b);
      const lead = f.phase === 'lead' ? ` · lead mode: worst wingman slot error ${Math.round(f.leadErr)} m (10 s window)` : '';
      const pass = f.flyby ? ` · pass ${f.passed ? 'done' : 'not yet'}, ${f.passMinH < 1e8 ? `${Math.round(f.passMinH)} m over the target` : '—'}` : '';
      return `✈ formation #${f.id} on ${f.name}: ${f.n} ${f.type} in ${f.shape}, phase ${f.phase}, ${sys.sys.flying(f)} flying · impacts ${f.impacts} (${sys.sys.near(f)} within 150 m; distances ${ds.join(' ')}) · lost ${f.lost}${pass}${lead}`;
    }
    return formationCmd(args, ctx);
  },
  DOC,
  { feature: NAME, aliases: ['jumbos'] },
);

registerAgentCommand(
  'formationcam',
  (args) => {
    if (!sys) return 'error: formations are off';
    const a = args[0];
    if (a === 'on' || a === 'off') sys.camOn = a === 'on';
    else if (!a) sys.camOn = !sys.camOn;
    else return 'error: formationcam on|off';
    return `🎬 FORMATION CAM ${sys.camOn ? 'on' : 'off'}`;
  },
  'formationcam on|off · the cinematic camera of jumbo formations (head-on wall, cockpit, alongside, impacts in slow-mo, crane up); saved (Y11)',
  { feature: NAME },
);

registerAgentState(NAME, () => {
  if (!sys) return null;
  const f = sys.sys.last;
  return {
    active: sys.sys.active, called: sys.sys.called, crashed: sys.sys.crashed, cam: sys.camOn, camActive: sys.cam.active,
    last: f
      ? { id: f.id, name: f.name, n: f.n, type: f.type, shape: f.shape, phase: f.phase, flying: sys.sys.flying(f), impacts: f.impacts, near150: sys.sys.near(f), lost: f.lost, flyby: f.flyby, passH: f.passMinH < 1e8 ? Math.round(f.passMinH) : null, leadErr: Math.round(f.leadErr) }
      : null,
  };
});

// ───────────────────────────── god menu / spawn / codex ─────────────────────────────
const gctx = () => sys?.ctx ?? null;
const say = (r: string) => sys?.report(r);
const opts = () => {
  const S = sys?.save?.data;
  return `${S?.count || ''} ${S?.type ?? 'jumbo'} ${S?.shape ?? 'wall'}`.trim();
};

registerGodItem({
  id: 'formation.map', tab: 'chaos', section: 'Spectacle', label: 'Jumbo formation · pick the target on the map', icon: '✈', feature: NAME, kind: 'button',
  onPress: () => {
    const ctx = gctx();
    if (!ctx) return;
    window.setTimeout(() => {
      const ok = ctx.features.map?.pickPoint(
        (p: MapPoint | null) => {
          if (!p || !sys) return;
          say(ctx.commands.exec(`formation ${opts()} at ${Math.round(p.ax)} ${Math.round(p.az)}`));
        },
        { title: 'Where should the formation hit?', icon: '✈' },
      );
      if (!ok) say(ctx.commands.exec(`formation ${opts()} at here`));
    }, 90);
  },
  command: 'formation 20 jumbo wall at downtown in 30',
});

registerGodItem({
  id: 'formation.here', tab: 'chaos', section: 'Spectacle', label: 'Jumbo formation at the crosshair', icon: '🎯', feature: NAME, kind: 'button',
  onPress: () => {
    const ctx = gctx();
    if (ctx) say(ctx.commands.exec(`formation ${opts()} at here`));
  },
  command: 'formation 20 jumbo wall at here',
});

registerGodItem({
  id: 'formation.flyby', tab: 'chaos', section: 'Spectacle', label: 'Jumbo formation flyby over you', icon: '🛫', feature: NAME, kind: 'button',
  onPress: () => {
    const ctx = gctx();
    if (ctx) say(ctx.commands.exec(`formation ${opts()} at me flyby`));
  },
  command: 'formation 20 jumbo line at me flyby',
});

registerGodItem({
  id: 'formation.leadit', tab: 'chaos', section: 'Spectacle', label: 'LEAD IT · board the formation leader', icon: '👨‍✈️', feature: NAME, kind: 'button',
  onPress: () => say(sys ? sys.lead() : 'error: formations are off'),
  command: 'formation lead',
});

registerGodItem({
  id: 'formation.shape', tab: 'chaos', section: 'Spectacle', label: 'Formation shape', icon: '🔷', feature: NAME, kind: 'choice',
  options: FORMATION_SHAPES.map((s) => ({ value: s, label: SHAPE_LABEL[s] })),
  get: () => sys?.save?.data.shape ?? 'wall',
  set: (v) => {
    const s = shapeOf(String(v));
    if (s) sys?.save?.update((d) => void (d.shape = s));
  },
  command: 'formation 20 jumbo v at downtown',
});

registerGodItem({
  id: 'formation.type', tab: 'chaos', section: 'Spectacle', label: 'Formation planes', icon: '🛩', feature: NAME, kind: 'choice',
  options: TYPES.map((t) => ({ value: t, label: TYPE_LABEL[t] })),
  get: () => sys?.save?.data.type ?? 'jumbo',
  set: (v) => {
    const t = typeOf(String(v));
    if (t) sys?.save?.update((d) => void (d.type = t));
  },
  command: 'formation 12 mix diamond at downtown',
});

registerGodItem({
  id: 'formation.count', tab: 'chaos', section: 'Spectacle', label: 'Formation size', icon: '#️⃣', feature: NAME, kind: 'choice',
  options: [
    { value: '0', label: 'Auto (20 / 12 / 8 by quality)' },
    { value: '5', label: '5' },
    { value: '8', label: '8' },
    { value: '12', label: '12' },
    { value: '20', label: '20' },
  ],
  get: () => String(sys?.save?.data.count ?? 0),
  set: (v) => {
    const n = Math.max(0, Math.min(FCFG.count.max, parseInt(String(v), 10) || 0));
    sys?.save?.update((d) => void (d.count = n));
  },
  command: 'formation 8 jumbo wall at downtown',
});

registerGodItem({
  id: 'formation.camtoggle', tab: 'chaos', section: 'Spectacle', label: 'FORMATION CAM', icon: '🎬', feature: NAME, kind: 'toggle',
  get: () => FCFG.cam.on,
  set: (v) => {
    if (sys) sys.camOn = !!v;
    else FCFG.cam.on = !!v;
  },
  command: 'formationcam on',
});

registerSpawnable({
  id: 'formation.jumbo', name: 'Jumbo formation', icon: '✈', group: 'Spectacle', feature: NAME, footprint: 400, cost: { bodies: 20, draws: 100 },
  spawn: (at, ctx) => {
    if (!sys) return null;
    const off = ctx.origin.offset;
    const S = sys.save?.data;
    const r = sys.call({
      tx: at.position.x + off.x, tz: at.position.z + off.z, ty: at.position.y, name: 'the spot', n: S?.count || undefined, type: S?.type ?? 'jumbo', shape: S?.shape ?? 'wall',
    });
    sys.report(r);
    if (r.startsWith('error')) return null;
    const f = sys.sys.last;
    return {
      get alive() {
        return !!f && !f.over;
      },
      get position() {
        return f ? f.pose.pos : null;
      },
      despawn: () => {
        if (!f || !sys) return;
        if (sys.cam.active) sys.cam.stop();
        sys.sys.cancelOne(f);
      },
    };
  },
});

registerCodex({
  id: 'Y11', title: 'Jumbo formation', pitch: 'Twenty jumbos in formation, aimed at anything you like. Or lead them yourself.', category: 'Air', feature: NAME,
  controls: {
    pc: 'Tab → Chaos → Spectacle → "Jumbo formation" (map / crosshair / flyby over you; shape, planes and size are choices there) · Tab → Spawn → Spectacle · 🎬 chip = FORMATION CAM · LEAD IT button = board the leader, the rest follow you',
    pad: 'GOD → Chaos → Spectacle → Jumbo formation (map: stick moves the cursor, FIRE confirms) · LEAD IT = the context button',
    phone: '☰ GOD → Chaos → Spectacle → Jumbo formation → tap the map · 🎬 chip = FORMATION CAM · LEAD IT in the context slot while they fly',
  },
  tryIt: 'sunset; car; teleport beach; wait 2; formation 20 jumbo wall at downtown in 30',
});
