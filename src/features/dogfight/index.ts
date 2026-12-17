/**
 * P08 · AI DOGFIGHTS (T7). Two teams of AI jets (Red: Vipers + Hammerheads, Blue: Wraiths + Vipers) fight on their
 * own: guns passes, heat-seekers, flares, stray missiles that find airliners, burning last stands that ram or eject.
 *  - src/missiles/Dogfight.ts (the fight: rosters, X01 hosts / targets, weapons, attribution, last stand, end rules)
 *    + src/missiles/dogfightAI.ts (pure pilot logic + kinematic jet step).
 *  - DogfightCam.ts: the DOGFIGHT CAM (best chase in the sky, kill cuts, last-stand follow).
 *  - Here: god menu (Chaos → Dogfights), spawnable, F06 chaos event, 🎬 chip, NEXT PAIR, join panel, commands, Codex.
 */
import * as THREE from 'three';
import type { GameContext, HudButtonHandle } from '../../game/contracts';
import { registerFeature, type FeatureSystem } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerSpawnable } from '../../game/registry';
import { registerChaosEvent } from '../chaos/registry';
import { playerAt } from '../airstrikes/util';
import { Dogfight, TEAM_NAMES } from '../../missiles/Dogfight';
import { DCFG } from './config';
import { DogfightCam } from './DogfightCam';

const NAME = 'dogfight';

/** ctx.features.dogfight: start / end fights from other features (F06, presets). */
export interface DogfightApi {
  /** Start a fight at ABSOLUTE (ax, az); size per side; agl over the ground. Report text. */
  start(ax: number, az: number, size?: number, agl?: number): string;
  end(remove?: boolean): number;
  readonly active: boolean;
  /** "DOGFIGHT red 3 · blue 2 · missiles 2 · last kill …" */
  line(): string;
  camOn: boolean;
}

declare module '../../game/features' {
  interface FeatureMap {
    dogfight: DogfightApi;
  }
}

interface Saved {
  cam: boolean;
}

const _v = new THREE.Vector3();
const _f = new THREE.Vector3();

/** Default size per side by quality (low 2v2, medium 3v3, high 4v4). */
function defaultSize(ctx: GameContext): number {
  const S = DCFG.spawn;
  const q = ctx.quality.level;
  return q === 'low' ? S.sizeLow : q === 'high' ? S.sizeHigh : S.sizeMedium;
}

class DogfightFeature implements FeatureSystem, DogfightApi {
  readonly name = NAME;
  readonly df: Dogfight;
  readonly cam: DogfightCam;
  private save: { readonly data: Saved; update(fn: (d: Saved) => void): void } | null = null;
  private btns: HudButtonHandle[] = [];
  private offs: (() => void)[] = [];
  private panel: HTMLDivElement | null = null;
  private panelT = 0;
  private nearT = 0;
  private near = false;
  lastSize = 3;

  constructor(readonly ctx: GameContext) {
    this.df = new Dogfight(ctx);
    this.cam = new DogfightCam(ctx, this.df);
    this.df.onStart = () => this.showPanel();
    this.df.onEnd = () => {
      this.hidePanel();
      if (this.cam.active) this.cam.stop();
    };
    // 🎬 DOGFIGHT CAM chip (top bar) while a fight is within 10 km; ▶ NEXT PAIR while the cam rolls
    this.btns.push(
      ctx.ui.addButton({
        id: 'dogfight.cam', slot: 'chip', label: 'DOGFIGHT CAM', icon: '🎬', modes: 'all', priority: 6,
        visible: () => this.df.active && this.near, active: () => this.cam.active, onPress: () => this.toggleCam(),
      }),
      ctx.ui.addButton({
        id: 'dogfight.next', slot: 'context', label: 'NEXT PAIR', icon: '▶', modes: 'all', priority: 4,
        visible: () => this.cam.active, onPress: () => this.cam.next(),
      }),
    );
  }

  init(): void {
    const { ctx } = this;
    this.save = ctx.save.feature<Saved>(NAME, { cam: false });
    DCFG.cam.on = this.save.data.cam === true;
    this.df.init();
    this.offs.push(
      ctx.events.on('dogfightKill', (e) => {
        if (this.cam.active) this.cam.kill(e.victimId, e.weapon === 'aam');
        else if (ctx.director?.on && e.position.distanceTo(ctx.engine.camera.position) < 3000) {
          const sp = ctx.skyTraffic?.byId(e.victimId);
          ctx.director.request({ position: e.position.clone(), kind: 'dogfightKill', subject: sp?.visual.root ?? null, radius: 40, duration: 3, score: 2 });
        }
      }),
      ctx.events.on('dogfight.lastStand', (e) => this.cam.stand(e.id)),
      ctx.events.on('originShift', (e) => this.cam.shift(e.delta.x, e.delta.z)),
      ctx.events.on('physicsBudget.cleanup', () => {
        this.cam.stop();
        this.df.end(true);
      }),
    );
    // V in the cam = next pair (V is a core key in other contexts: claimed only while the cam rolls)
    window.addEventListener('keydown', this.onKey, true);
  }

  private onKey = (e: KeyboardEvent): void => {
    if (!this.cam.active || e.code !== 'KeyV' || e.repeat || e.ctrlKey || e.metaKey || e.altKey) return;
    const t = e.target as HTMLElement | null;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    this.cam.next();
  };

  update(dt: number): void {
    this.df.update(dt);
  }

  /** Every frame in every state: the cam / chip / panel (real time). */
  uiUpdate(realDt: number): void {
    const { ctx, df } = this;
    this.nearT -= realDt;
    if (this.nearT <= 0) {
      this.nearT = 0.5;
      this.near = df.active && df.centre(_v).distanceTo(ctx.engine.camera.position) < DCFG.cam.nearR + 4000;
    }
    if (this.cam.cancelled) {
      this.cam.cancelled = false;
      this.camOn = false;
    }
    if (DCFG.cam.on && df.active && this.near && this.cam.canStart && ctx.game.state === 'driving') this.cam.start();
    if (this.panel) {
      this.panelT -= realDt;
      if (this.panelT <= 0 || !df.active || df.playerSide >= 0) this.hidePanel();
    }
  }

  dispose(): void {
    window.removeEventListener('keydown', this.onKey, true);
    for (const o of this.offs) o();
    this.offs.length = 0;
    this.cam.dispose();
    this.df.dispose();
    for (const b of this.btns) b.remove();
    this.btns.length = 0;
    this.hidePanel();
    this.ctx.tasks.cancel(NAME);
  }

  // ───────────────────────────── API ─────────────────────────────
  start(ax: number, az: number, size?: number, agl?: number, name?: string): string {
    const n = size ?? defaultSize(this.ctx);
    this.lastSize = n;
    return this.df.start({ ax, az, size: n, agl, name });
  }

  end(remove = true): number {
    this.cam.stop();
    return this.df.end(remove);
  }

  get active(): boolean {
    return this.df.active;
  }

  line(): string {
    return this.df.line();
  }

  get camOn(): boolean {
    return DCFG.cam.on;
  }

  set camOn(on: boolean) {
    DCFG.cam.on = on;
    this.save?.update((d) => void (d.cam = on));
    if (!on) this.cam.stop();
    else if (this.df.active && this.near) this.cam.start();
  }

  toggleCam(): void {
    this.camOn = !DCFG.cam.on;
    this.ctx.events.emit('toast', { text: DCFG.cam.on ? '🎬 DOGFIGHT CAM on · V / ▶ = next pair' : '🎬 DOGFIGHT CAM off', ms: 1500 });
  }

  // ───────────────────────────── join panel (toast buttons) ─────────────────────────────
  private showPanel(): void {
    if (this.ctx.ui.recMode) return;
    this.hidePanel();
    const el = document.createElement('div');
    el.className = 'df-join';
    el.style.cssText =
      'position:fixed;left:50%;top:calc(max(10px, env(safe-area-inset-top)) + 46px);transform:translateX(-50%);z-index:40;' +
      'display:flex;gap:8px;align-items:center;padding:6px 8px 6px 12px;border-radius:999px;background:rgba(18,14,24,0.86);' +
      'border:1px solid rgba(255,255,255,0.3);color:#fff;font:600 13px/1.2 system-ui,sans-serif;pointer-events:auto;';
    const txt = document.createElement('span');
    txt.textContent = '✈ Dogfight! Pick a side:';
    el.append(txt);
    const mk = (label: string, bg: string, side: number) => {
      const b = document.createElement('button');
      b.textContent = label;
      b.style.cssText = `border:0;border-radius:999px;padding:7px 13px;font:700 13px system-ui,sans-serif;color:#fff;background:${bg};cursor:pointer;`;
      b.addEventListener('pointerdown', (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        this.df.join(side);
        this.hidePanel();
      });
      el.append(b);
    };
    mk('Join RED', '#d8473e', 0);
    mk('Join BLUE', '#2f7fd8', 1);
    const x = document.createElement('button');
    x.textContent = '✕';
    x.style.cssText = 'border:0;background:none;color:#fff;font:700 14px system-ui;padding:4px 6px;cursor:pointer;';
    x.addEventListener('pointerdown', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      this.hidePanel();
    });
    el.append(x);
    (document.getElementById('ui-root') ?? document.body).append(el);
    this.panel = el;
    this.panelT = 14;
  }

  private hidePanel(): void {
    this.panel?.remove();
    this.panel = null;
  }
}

let sys: DogfightFeature | null = null;
registerFeature({
  name: NAME, ids: ['P08'], slot: 'postVehicle', order: 8,
  create: (ctx) => {
    sys = new DogfightFeature(ctx);
    ctx.features.dogfight = sys;
    return sys;
  },
});

// ───────────────────────────── commands ─────────────────────────────
/** A point phrase → ABSOLUTE x/z + name. here = 3 km ahead of you (camera heading), me = over you, ahead N, x z, a place. */
function point(ctx: GameContext, words: string[]): { ax: number; az: number; name: string } | string {
  const off = ctx.origin.offset;
  if (words[0] === 'over' || words[0] === 'at') words.shift();
  const w0 = words[0];
  const ahead = (d: number, name: string) => {
    if (!playerAt(ctx, _v)) _v.copy(ctx.engine.camera.position);
    ctx.engine.camera.getWorldDirection(_f);
    _f.y = 0;
    if (_f.lengthSq() < 1e-4) _f.set(0, 0, -1);
    _f.normalize();
    return { ax: _v.x + _f.x * d + off.x, az: _v.z + _f.z * d + off.z, name };
  };
  if (!words.length || w0 === 'here' || w0 === 'there') {
    if (words.length) words.shift();
    return ahead(3000, 'the sky ahead');
  }
  if (w0 === 'ahead') {
    words.shift();
    const d = parseFloat(words[0] ?? '');
    if (Number.isFinite(d)) words.shift();
    return ahead(Number.isFinite(d) ? d : 3000, 'the sky ahead');
  }
  if (w0 === 'me' || w0 === 'player' || w0 === 'you') {
    words.shift();
    if (!playerAt(ctx, _v)) return 'error: no player position';
    return { ax: _v.x + off.x, az: _v.z + off.z, name: 'you' };
  }
  const a = parseFloat(words[0]), b = parseFloat(words[1] ?? '');
  if (Number.isFinite(a) && Number.isFinite(b)) {
    words.splice(0, 2);
    return { ax: a, az: b, name: `${Math.round(a)} ${Math.round(b)}` };
  }
  for (let n = words.length; n >= 1; n--) {
    const t = ctx.commands.findTarget(words.slice(0, n));
    if (t) {
      words.splice(0, n);
      return { ax: t.x, az: t.z, name: t.name };
    }
  }
  return `error: no place "${words.join(' ')}" (here | me | ahead N | x z | a place name)`;
}

function startCmd(args: string[], ctx: GameContext): string {
  if (!sys) return 'error: dogfights are off';
  const words: string[] = [];
  let size: number | undefined;
  let agl: number | undefined;
  for (let i = 0; i < args.length; i++) {
    const k = args[i];
    const vs = /^(\d)v(\d)$/.exec(k);
    if (vs) size = parseInt(vs[1], 10);
    else if (k === 'size' || k === 'alt' || k === 'agl') {
      const v = parseFloat(args[i + 1] ?? '');
      i++;
      if (!Number.isFinite(v)) return `error: ${k} needs a number`;
      if (k === 'size') size = v;
      else agl = THREE.MathUtils.clamp(v, 300, 9000);
    } else words.push(k);
  }
  const p = point(ctx, words);
  if (typeof p === 'string') return p;
  if (ctx.game.state === 'paused') ctx.game.resume();
  else if (ctx.game.state !== 'driving') ctx.game.play();
  return sys.start(p.ax, p.az, size, agl, p.name);
}

const DOC =
  'dogfight [here | me | ahead N | x z | <place>] [size 2|3|4|6] [alt m] · dogfight join red|blue|off · dogfight cam on|off · ' +
  'dogfight next · dogfight end · dogfight log — P08 AI dogfights: Red (Vipers + Hammerheads) vs Blue (Wraiths + Vipers) start 6 km ' +
  'apart and fight on their own (guns, heat-seekers, flares, last stands). here = 3 km ahead of you; x z ABSOLUTE; alt = metres over the ' +
  'ground (default 1.5–3.5 km, near an airliner corridor when one is close). Size per side: default 2 / 3 / 4 by quality, 6 on high only. ' +
  'You are neutral until you damage a jet (or join): then the other team hunts you. Fights take 40–120 s.';

registerAgentCommand(
  'dogfight',
  (args, _raw, ctx) => {
    if (!sys) return 'error: dogfights are off';
    const s = sys;
    const sub = args[0] ?? '';
    if (sub === 'end' || sub === 'stop' || sub === 'off' || sub === 'cancel') {
      const n = s.end(true);
      return `✈ dogfight ended · ${n} fighter(s) left the sky`;
    }
    if (sub === 'join' || sub === 'side') {
      const a = args[1] ?? '';
      if (!s.df.active) return 'error: no dogfight (dogfight here)';
      if (a === 'red') return s.df.join(0);
      if (a === 'blue') return s.df.join(1);
      if (a === 'off' || a === 'none' || a === 'neutral') return s.df.join(-1);
      return 'error: dogfight join red|blue|off';
    }
    if (sub === 'cam') {
      const a = args[1];
      if (a === 'on' || a === 'off') s.camOn = a === 'on';
      else if (!a) s.camOn = !s.camOn;
      else return 'error: dogfight cam on|off';
      return `🎬 DOGFIGHT CAM ${s.camOn ? 'on' : 'off'}${s.camOn && !s.df.active ? ' (it rolls when a fight is within 10 km)' : ''}`;
    }
    if (sub === 'next') {
      if (!s.cam.active) return 'error: the DOGFIGHT CAM is not rolling (dogfight cam on)';
      s.cam.next();
      return '🎬 next pair';
    }
    if (sub === 'log') {
      const d = s.df;
      const k = d.kills.map((e) => `${Math.round(e.t)}s ${e.killer} → ${e.victim} (${e.weapon})`).join(' · ');
      const st = d.stats;
      return `${d.line()} · kills: ${k || 'none'} · strays ${st.strays}${d.strayLog.length ? ` (${d.strayLog[0]})` : ''} · missiles ${st.missiles}, rounds ${st.rounds}, flares ${st.flares} (${st.diverted} diverted), last stands ${st.lastStands} (rams ${st.rams}, ejects ${st.ejects}), floor saves ${st.floorSaves} · peak g ${d.fighters.map((f) => `${f.name.split(' ').slice(0, 2).join(' ')} ${f.nPeak.toFixed(1)}/${f.gMax}`).join(', ')}`;
    }
    if (sub === 'status' || sub === 'info' || (!sub && s.df.active)) return `${s.df.line()} · DOGFIGHT CAM ${s.camOn ? 'on' : 'off'}`;
    return startCmd(args, ctx);
  },
  DOC,
  { feature: NAME, aliases: ['dogfights'] },
);

registerAgentState(NAME, () => (sys ? { ...sys.df.info(), cam: sys.camOn, camActive: sys.cam.active, shot: sys.cam.active ? sys.cam.shot : null } : null));

// ───────────────────────────── god menu / spawn / chaos ─────────────────────────────
const report = (ctx: GameContext, r: string) => ctx.events.emit('toast', { text: r.startsWith('error') ? `⚠ ${r.slice(7)}` : r.split(' · ')[0], ms: 2400 });

registerGodItem({
  id: 'dogfight.start', tab: 'chaos', section: 'Dogfights', label: 'Dogfight here (3 km ahead)', icon: '✈', feature: NAME, kind: 'choice',
  options: [
    { value: '2', label: '2 v 2' },
    { value: '3', label: '3 v 3' },
    { value: '4', label: '4 v 4' },
    { value: '6', label: '6 v 6 (high)' },
  ],
  get: () => String(sys?.lastSize ?? 3),
  set: (v) => {
    const ctx = sys?.ctx;
    if (ctx) report(ctx, ctx.commands.exec(`dogfight here size ${v}`));
  },
  command: 'dogfight here size 4',
});

registerGodItem({
  id: 'dogfight.join', tab: 'chaos', section: 'Dogfights', label: 'Your side', icon: '🎯', feature: NAME, kind: 'choice',
  options: [
    { value: 'off', label: 'Neutral' },
    { value: 'red', label: 'Red' },
    { value: 'blue', label: 'Blue' },
  ],
  get: () => (sys && sys.df.playerSide >= 0 ? (sys.df.playerSide ? 'blue' : 'red') : 'off'),
  set: (v) => {
    const ctx = sys?.ctx;
    if (ctx) report(ctx, ctx.commands.exec(`dogfight join ${v}`));
  },
  command: 'dogfight join blue',
});

registerGodItem({
  id: 'dogfight.cam', tab: 'chaos', section: 'Dogfights', label: 'DOGFIGHT CAM', icon: '🎬', feature: NAME, kind: 'toggle',
  get: () => DCFG.cam.on,
  set: (v) => {
    if (sys) sys.camOn = !!v;
    else DCFG.cam.on = !!v;
  },
  command: 'dogfight cam on',
});

registerGodItem({
  id: 'dogfight.end', tab: 'chaos', section: 'Dogfights', label: 'Dogfight end', icon: '🛑', feature: NAME, kind: 'button',
  onPress: () => {
    const ctx = sys?.ctx;
    if (ctx) report(ctx, ctx.commands.exec('dogfight end'));
  },
  command: 'dogfight end',
});

registerSpawnable({
  id: 'dogfight', name: 'Dogfight (AI jets, Red vs Blue)', icon: '✈', group: 'Air', feature: NAME, footprint: 3000,
  cost: { bodies: 8 },
  spawn: (at, ctx) => {
    if (!sys) return null;
    const off = ctx.origin.offset;
    const r = sys.start(at.position.x + off.x, at.position.z + off.z);
    report(ctx, r);
    if (r.startsWith('error')) return null;
    const s = sys;
    return {
      get alive() {
        return s.df.active;
      },
      get position() {
        return s.df.active ? s.df.centre(new THREE.Vector3()) : null;
      },
      despawn: () => void s.end(true),
    };
  },
});

registerChaosEvent({
  id: 'dogfight', title: 'Dogfight overhead', icon: '✈', feature: NAME, weight: 0.7, minLevel: 2, cooldown: 360, favour: false,
  needs: (ctx) => !!sys && !sys.df.active && !!ctx.skyTraffic,
  place: 'any', range: [1500, 4000], rangeFlying: [2000, 5000],
  headline: (w) => `Fighter jets dogfighting ${w.label}: watch for stray missiles`,
  run: (ctx, where, o) => {
    if (!sys) return null;
    const off = ctx.origin.offset;
    const size = Math.max(2, Math.min(defaultSize(ctx) + (o.power > 1.2 ? 1 : 0), ctx.quality.level === 'high' ? 6 : 4));
    const r = sys.start(where.position.x + off.x, where.position.z + off.z, size, undefined, 'the chaos sky');
    if (r.startsWith('error')) return null;
    const s = sys;
    return { duration: 150, alive: () => s.df.active, cancel: () => void s.df.end(false), headline: `Dogfight overhead: ${size} v ${size} jets` };
  },
});

registerCodex({
  id: 'P08', title: 'Dogfights', pitch: 'Jets fight on their own; join a side or watch stray missiles find new targets.', category: 'Air', feature: NAME,
  controls: {
    pc: `Tab → Chaos → Dogfights → "Dogfight here" (2v2 / 3v3 / 4v4 / 6v6) · in a jet: shoot a jet to join the OTHER side (or "Join RED / BLUE" on the panel) · 🎬 chip = DOGFIGHT CAM, V = next pair · H = flares when they come for you`,
    pad: 'GOD → Chaos → Dogfights · CAM chip = DOGFIGHT CAM, the context button = next pair · in a jet: FIRE at one side to join the other',
    phone: '☰ GOD → Chaos → Dogfights · "Join RED / BLUE" buttons · 🎬 DOGFIGHT CAM chip in the top bar, ▶ NEXT PAIR',
  },
  tryIt: 'day; fly viper agl 2500; wait 1; dogfight ahead 4000 size 3; dogfight cam on',
});

export { TEAM_NAMES };
