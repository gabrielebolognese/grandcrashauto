/**
 * FR-0028 · MULTI-CAMERA TAKES (T2): `cams add <name> <camera spec>` names extra film cameras. The recorder
 * (public/endpoint/film.mjs) then draws every simulated tick once per camera into its own MP4: one run of the
 * simulation, the same explosion, debris and timing from every angle. Cam.ts = the cameras (a solver of their own
 * each: nothing the game camera does moves them), Capture.ts = the extra renders + union culling; here: the command,
 * `gca.film.cams()` / `shots()` (through ctx.features.multicam), live "look through", god menu, Codex, agent state.
 */
import type * as THREE from 'three';
import type { CameraOverride, CameraOverridePose, GameContext } from '../../game/contracts';
import { defineFeatureConfig, registerFeature, type FeatureSystem } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem } from '../../game/registry';
import { fix } from '../../core/math';
import { ExtraCam, isViewWord, SharedCar } from './Cam';
import { Capture } from './Capture';

const NAME = 'multicam';

/** max = extra cameras at once (the game camera is one more). */
const CFG = defineFeatureConfig(NAME, { max: 3 });

export interface ExtraCamInfo {
  name: string;
  kind: string;
  /** The camera spec as the scene wrote it, and the moves sent to it since. */
  spec: string;
  moves: string[];
}

export interface MulticamApi {
  /** The extra cameras that have a picture (film order). */
  info(): ExtraCamInfo[];
  /** The current tick drawn once per extra camera → JPEG data URLs by name. Steps nothing. */
  shots(quality?: number): Record<string, string>;
  /** FR-0029: the same draws, but each picture is left on the canvas for sink(name) to read (the fast film loop). */
  shotsTo(sink: (name: string) => void): void;
  /** Where a LOCAL point is in each extra camera's frame (px of a W × H frame, null = outside); null = no extra cameras. */
  project(local: THREE.Vector3, W: number, H: number): Record<string, [number, number] | null> | null;
  /** The `cams …` command (words after "cams"). */
  command(args: string[]): string;
  /** FR-0031: where every extra camera with a picture is right now: name → px py pz qx qy qz qw fov near far (local). */
  poses(): Record<string, number[]> | null;
}

declare module '../../game/features' {
  interface FeatureMap {
    multicam: MulticamApi;
  }
}

const RESERVED = new Set(['main', 'add', 'new', 'set', 'remove', 'rm', 'del', 'delete', 'clear', 'off', 'reset', 'list', 'status', 'view', 'through', 'all', 'here']);
const SPEC_HELP = 'freecam at X Z up H look X Z up H fov F · freecam track me side · cam hood | chase | orbit | cockpit | wing [fov F] [dist D] [up H] · camera frame jets me side fill 0.6 · here';

class Multicam implements FeatureSystem, MulticamApi {
  readonly name = NAME;
  private readonly cams: ExtraCam[] = [];
  private readonly car: SharedCar;
  private readonly capture: Capture;
  private offs: (() => void)[] = [];
  private wide = false;
  /** The extra camera the game camera looks through (live preview), or null. */
  private viewing: ExtraCam | null = null;
  private readonly through: CameraOverride;

  constructor(private readonly ctx: GameContext) {
    this.car = new SharedCar(ctx);
    this.capture = new Capture(ctx);
    this.through = {
      owner: NAME, blendIn: 0, blendOut: 0, shake: false, cancellable: true, rawFov: true,
      pose: (_dt: number, out: CameraOverridePose): boolean => {
        const c = this.viewing;
        if (!c || !c.ok) return false;
        out.pos.copy(c.pose.pos);
        out.quat.copy(c.pose.quat);
        out.fov = c.pose.fov;
        return true;
      },
      onEnd: () => {
        this.viewing = null;
      },
    };
  }

  init(): void {
    const ev = this.ctx.events;
    this.offs.push(
      ev.on('originShift', ({ delta }) => {
        for (const c of this.cams) c.shift(delta.x, delta.z);
        this.car.frame.shift(delta.x, delta.z);
      }),
      ev.on('filming.reset', () => this.clear()), // --batch: the next shot names its own cameras
    );
  }

  update(): void {
    const { ctx, cams } = this;
    if (!cams.length) {
      if (this.wide) this.capture.setViews(cams, (this.wide = false));
      return;
    }
    const dt = Math.min(0.1, Math.max(0, ctx.engine.realDt));
    let rides = false;
    for (let i = 0; i < cams.length; i++) if (cams[i].needsCar) rides = true;
    if (rides) this.car.refresh(dt);
    for (let i = 0; i < cams.length; i++) cams[i].solve(dt);
    if (rides) this.car.frame.settle();
    // hand-made culling keeps what the extra cameras see, while a recorder films
    this.wide = ctx.engine.filming;
    this.capture.setViews(cams, this.wide);
  }

  dispose(): void {
    this.clear();
    this.capture.dispose();
    for (const o of this.offs) o();
    this.offs.length = 0;
  }

  // ── MulticamApi ──
  info(): ExtraCamInfo[] {
    const out: ExtraCamInfo[] = [];
    for (const c of this.cams) if (c.ok) out.push({ name: c.name, kind: c.kind, spec: c.spec, moves: c.moves.slice() });
    return out;
  }

  poses(): Record<string, number[]> | null {
    if (!this.cams.length) return null;
    const out: Record<string, number[]> = {};
    const far = this.ctx.engine.camera.far;
    for (const c of this.cams) {
      if (!c.ok) continue;
      const p = c.pose.pos, q = c.pose.quat;
      out[c.name] = [p.x, p.y, p.z, q.x, q.y, q.z, q.w, c.pose.fov, c.near, far];
    }
    return out;
  }

  shots(quality = 0.94): Record<string, string> {
    return this.capture.shots(this.cams, quality);
  }

  shotsTo(sink: (name: string) => void): void {
    this.capture.shots(this.cams, 0, sink);
  }

  project(local: THREE.Vector3, W: number, H: number): Record<string, [number, number] | null> | null {
    return this.cams.length ? this.capture.project(this.cams, local, W, H) : null;
  }

  private find(name: string | undefined): ExtraCam | undefined {
    return this.cams.find((c) => c.name === name);
  }

  private clear(): void {
    this.look(null);
    for (const c of this.cams) c.dispose();
    this.cams.length = 0;
    this.capture.setViews(this.cams, (this.wide = false));
  }

  private remove(c: ExtraCam): void {
    if (this.viewing === c) this.look(null);
    c.dispose();
    this.cams.splice(this.cams.indexOf(c), 1);
  }

  /** The game camera looks through an extra camera (null = back to its own). */
  look(c: ExtraCam | null): void {
    const rig = this.ctx.cameraRig;
    if (!c) {
      const was = this.viewing;
      this.viewing = null;
      if (was && rig.override === this.through) rig.setOverride?.(null, 0);
      return;
    }
    this.viewing = c;
    if (rig.override !== this.through) rig.setOverride?.(this.through);
  }

  get viewName(): string {
    return this.viewing?.name ?? 'off';
  }

  /** God menu: a fixed camera where the game camera is now. */
  addHere(): void {
    let k = 1;
    while (this.find(`cam${k}`)) k++;
    const r = this.command(['add', `cam${k}`, 'here']);
    this.ctx.events.emit('toast', { text: /^error/.test(r) ? `⚠ ${r.replace(/^error:\s*/, '')}` : `🎥 Camera cam${k} stays here · ${this.cams.length} extra angle${this.cams.length === 1 ? '' : 's'}`, ms: 2400 });
  }

  /** God menu: look through extra camera n (1-based), 'off' = your own camera. */
  lookAt(v: string): void {
    const c = v === 'off' ? null : this.cams[parseInt(v, 10) - 1] ?? null;
    this.look(c);
    this.ctx.events.emit('toast', { text: c ? `🎥 Looking through "${c.name}" · C = your camera` : v === 'off' ? '🎥 Your own camera' : '⚠ No such camera: add one first', ms: 2000 });
  }

  clearUi(): void {
    const n = this.cams.length;
    this.clear();
    this.ctx.events.emit('toast', { text: n ? `🎥 ${n} extra camera${n === 1 ? '' : 's'} removed` : 'No extra cameras', ms: 1800 });
  }

  command(args: string[]): string {
    const a0 = args[0] ?? 'list';
    if (a0 === 'list' || a0 === 'status') return this.list();
    if (a0 === 'clear' || a0 === 'off' || a0 === 'reset') {
      const n = this.cams.length;
      this.clear();
      return n ? `cams: ${n} extra camera${n === 1 ? '' : 's'} removed, the game camera films alone` : 'cams: there were no extra cameras';
    }
    if (a0 === 'remove' || a0 === 'rm' || a0 === 'del' || a0 === 'delete') {
      if (args[1] === 'all') return this.command(['clear']);
      const c = this.find(args[1]);
      if (!c) return `error: cams remove: no camera "${args[1] ?? ''}" (${this.names() || 'none yet'})`;
      this.remove(c);
      return `cams: "${c.name}" removed, ${this.cams.length} extra left`;
    }
    if (a0 === 'view' || a0 === 'through') {
      const n = args[1] ?? 'off';
      if (n === 'off' || n === 'main' || n === 'none') {
        this.look(null);
        return 'cams: the game camera shows its own picture again';
      }
      const c = this.find(n);
      if (!c) return `error: cams view: no camera "${n}" (${this.names() || 'none yet'})`;
      if (!c.ok) return `error: cams view: "${n}" has nothing to film yet`;
      this.look(c);
      return `cams: the game camera looks through "${n}" (cams view off = its own picture; in a take this makes the main video a copy of "${n}")`;
    }
    const adding = a0 === 'add' || a0 === 'new';
    const named = adding || a0 === 'set';
    const name = named ? args[1] ?? '' : a0;
    const spec = args.slice(named ? 2 : 1);
    const have = this.find(name);
    if (!have) {
      if (!/^[a-z][a-z0-9_-]{0,15}$/.test(name) || RESERVED.has(name) || (!named && isViewWord(name)) || name === 'freecam' || name === 'cam' || name === 'camera')
        return `error: cams add <name> <camera>: "${name}" is not a camera name (a short word like low, top, hood2; "main" is the game camera)`;
      if (a0 === 'set' || !spec.length) return `error: cams: no camera "${name}" yet (cams add ${name} <camera>: ${SPEC_HELP})`;
      const max = Math.max(1, Math.min(8, Math.round(CFG.max)));
      if (this.cams.length >= max) return `error: cams: ${max} extra cameras at most (plus the game camera): cams remove <name> first (${this.names()})`;
      const c = new ExtraCam(this.ctx, name, this.car);
      const reply = c.apply(spec);
      if (/^\s*error\b/i.test(reply)) return reply.replace(/^\s*error:\s*/i, `error: cams add ${name}: `);
      this.cams.push(c);
      return `cams: "${name}" ${reply} · ${this.cams.length} extra camera${this.cams.length === 1 ? '' : 's'} + the game camera, one video each`;
    }
    if (!spec.length) return `error: cams ${name}: what should it do? (${SPEC_HELP})`;
    if (adding) {
      // the same name again: a new camera in its place (not a move of the old one)
      const c = new ExtraCam(this.ctx, name, this.car);
      const reply = c.apply(spec);
      if (/^\s*error\b/i.test(reply)) return reply.replace(/^\s*error:\s*/i, `error: cams add ${name}: `);
      const i = this.cams.indexOf(have);
      if (this.viewing === have) this.viewing = c;
      have.dispose();
      this.cams[i] = c;
      return `cams: "${name}" replaced: ${reply}`;
    }
    const reply = have.apply(spec);
    if (/^\s*error\b/i.test(reply)) return reply.replace(/^\s*error:\s*/i, `error: cams ${name}: `);
    return `cams: "${name}" ${reply}`;
  }

  private names(): string {
    return this.cams.map((c) => c.name).join(', ');
  }

  private list(): string {
    if (!this.cams.length) return `cams: no extra cameras: the game camera films alone (cams add <name> <camera>: ${SPEC_HELP})`;
    const o = this.ctx.origin.offset;
    const lines = this.cams.map((c) => {
      const p = c.pose.pos;
      const where = c.ok ? `at ${Math.round(p.x + o.x)} ${Math.round(p.z + o.z)} up ${Math.round(p.y)}, heading ${c.headingDeg()}°, fov ${Math.round(c.pose.fov)}°` : 'no picture yet';
      return `  ${c.name}: ${c.spec}${c.moves.length ? ` (+${c.moves.length} move${c.moves.length === 1 ? '' : 's'})` : ''} · ${c.shows} · ${where}`;
    });
    return `cams: ${this.cams.length} extra + the game camera ("main")${this.viewing ? `, the game camera looks through "${this.viewing.name}"` : ''}\n${lines.join('\n')}`;
  }

  json(): Record<string, unknown> {
    const o = this.ctx.origin.offset;
    return {
      n: this.cams.length,
      view: this.viewName,
      filming: this.wide,
      drawn: this.capture.drawn,
      ms: Math.round(this.capture.lastMs),
      cams: this.cams.map((c) => ({
        name: c.name, kind: c.kind, spec: c.spec, shows: c.shows, ok: c.ok,
        at: c.ok ? [fix(c.pose.pos.x + o.x, 1), fix(c.pose.pos.y, 1), fix(c.pose.pos.z + o.z, 1)] : null,
        heading: c.ok ? c.headingDeg() : null, fov: c.ok ? fix(c.pose.fov, 1) : null,
      })),
    };
  }
}

let sys: Multicam | null = null;

registerFeature({
  name: NAME,
  ids: ['FR-0028'],
  // after the vehicles and the game camera moved (photo mode 40, formation framing 41): poses of this tick
  slot: 'postCamera',
  order: 45,
  create: (ctx) => {
    sys = new Multicam(ctx);
    ctx.features.multicam = sys;
    return sys;
  },
});

const DOC =
  'cams add <name> <camera> · cams <name> <camera or move> · cams remove <name> · cams clear · cams list · cams view <name>|off — ' +
  'extra film cameras: the recorder films ONE run of the scene from the game camera ("main") and from each of them (up to 3 more), one MP4 each. ' +
  `<camera> = any camera of the scene language: ${SPEC_HELP}. ` +
  'Moves over time: cams low freecam move forward 20 up 4 over 5 · cams low freecam look 5 -1790 · cams hood cam chase. ' +
  'Nothing the game camera does (director, crash shots, shake, slow motion) moves them. cams view <name> = look through one while you play';

registerAgentCommand('cams', (a) => sys?.command(a) ?? 'error: the extra cameras are not running', DOC, { feature: NAME, aliases: [NAME, 'angles'] });
registerAgentState(NAME, () => sys?.json() ?? null);

registerGodItem({
  id: 'multicam.add', tab: 'world', section: 'Camera', label: 'Leave a film camera here (extra angle)', icon: '🎥', feature: NAME, kind: 'button',
  onPress: () => sys?.addHere(),
  command: 'cams add low here',
});

registerGodItem({
  id: 'multicam.view', tab: 'world', section: 'Camera', label: 'Look through an extra camera', icon: '👁️', feature: NAME, kind: 'choice',
  options: [{ value: 'off', label: 'My camera' }, { value: '1', label: 'Camera 1' }, { value: '2', label: 'Camera 2' }, { value: '3', label: 'Camera 3' }],
  get: () => {
    const v = sys?.viewName ?? 'off';
    const i = v === 'off' ? -1 : (sys?.info().findIndex((c) => c.name === v) ?? -1);
    return i >= 0 && i < 3 ? String(i + 1) : 'off';
  },
  set: (v) => sys?.lookAt(String(v)),
  command: 'cams view low',
});

registerGodItem({
  id: 'multicam.clear', tab: 'world', section: 'Camera', label: 'Remove the extra cameras', icon: '🧹', feature: NAME, kind: 'button',
  onPress: () => sys?.clearUi(),
  command: 'cams clear',
});

registerCodex({
  id: 'FR-0028',
  title: 'Multi-camera takes',
  pitch: 'Leave cameras around the scene: one crash, filmed from every angle at once, with the same debris in each.',
  category: 'Camera & time',
  feature: NAME,
  controls: {
    pc: 'Tab → World → Camera → Leave a film camera here · Look through an extra camera · C = your camera back',
    pad: 'GOD → World → Camera → Leave a film camera here · Look through an extra camera · CAM = your camera back',
    phone: '☰ GOD → World → Camera → Leave a film camera here · Look through an extra camera · drag = your camera back',
  },
  tryIt: 'director off; cams add low freecam at ahead 40 up 2 look me fov 40; cams add top freecam at ahead 20 up 30 look me fov 50; cams add hood cam hood; cams view low; gas 4; wait 4; cams view top; wait 3; cams view off',
});
