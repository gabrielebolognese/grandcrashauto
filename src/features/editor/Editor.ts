import * as THREE from 'three';
import { TransformControls } from 'three/examples/jsm/controls/TransformControls.js';
import { reportError } from '../../core/debugOverlay';
import { CONFIG } from '../../config';
import { len2 } from '../../core/math';
import { G, groups } from '../../core/Physics';
import { warmMaterials, type WarmItem } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import { registry, type Handoff, type Playable, type SpawnableDef } from '../../game/registry';
import { resolveSpawnable } from '../spawn/resolve';
import { DirectorSound } from '../director/Sound';
import { ED } from './config';
import { EditorCamera } from './EditorCamera';
import { History, type EditOp } from './History';
import { Library } from './Library';
import { cloneLayout, cloneObj, clampScale, newLayout, uniformScale, type Layout, type LayoutObject, type LayoutStart, type Vec3 } from './Layout';
import { BOX, Overlay } from './Overlay';
import { Palette, type GizmoMode } from './Palette';
import { defaultHalf, makePlaced, PlacedOps, quatOf, type Placed } from './Placed';
import { Radial, type RadialItem, type RadialPage } from './Radial';

export type EditorState = 'off' | 'build' | 'play';

const DEG = Math.PI / 180;
const START_ID = 'editor.start';
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _o = new THREE.Vector3();
const _d = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _e = new THREE.Euler(0, 0, 0, 'YXZ');
const _ndc = new THREE.Vector2();
const _ray = new THREE.Raycaster();
const _down = new THREE.Vector3(0, -1, 0);

/** Pad (standard mapping) buttons the editor polls itself (weapons own FIRE / ALT / WHEEL as actions in every mode). */
const PAD_RB = 5;
const PAD_LB = 4;
const PAD_DDOWN = 13;

/** The radial palette's first page fills up with these until you have used enough things yourself. */
const RADIAL_DEFAULTS = ['god.ramp', 'god.ramp.mega', 'god.crate-stack', 'god.tnt-stack', 'god.dumb-car.muscle', 'explosives.barrelStack', 'god.crate', 'god.crowd'];

/** "Dumb coupe (no driver, all crumple)" → "Dumb coupe": radial slots are small. */
function shortName(n: string): string {
  return n.replace(/\s*\(.*\)\s*$/, '') || n;
}

export interface PickHit {
  /** LOCAL point. */
  p: THREE.Vector3;
  /** The placed object under the ray, if any. */
  obj: Placed | null;
  /** Hit the start marker. */
  start: boolean;
  dist: number;
  ok: boolean;
}

/**
 * G06 · The world editor (feature 'editor', player mode 'editor'). One layout session at a time:
 *  - BUILD: the editor is the active playable (free-fly camera, palette, gizmos); placed objects are frozen.
 *  - PLAY: the layout is snapshotted, everything goes live and you become the start playable at the start pose.
 *  - BUILD again: every live instance is despawned and the snapshot respawns (time-sliced), the camera is where you
 *    left it, and the path of the last PLAY stays as a ghost ribbon.
 * Objects go through G04's registry (SpawnableDef.spawn); PlacedOps captures their bodies to freeze them.
 */
export class Editor implements FeatureSystem {
  readonly name = 'editor';
  readonly cam: EditorCamera;
  readonly ops: PlacedOps;
  readonly hist: History;
  readonly lib: Library;
  private st: EditorState = 'off';
  private lay: Layout | null = null;
  private placed: Placed[] = [];
  private byId = new Map<number, Placed>();
  private nextId = 1;
  private overlay: Overlay | null = null;
  private palette: Palette | null = null;
  private tc: TransformControls | null = null;
  private tcHelper: THREE.Object3D | null = null;
  private readonly proxy = new THREE.Object3D();
  private sel: Placed[] = [];
  private startSel = false;
  private armedId: string | null = null;
  private gm: GizmoMode = 'move';
  private snapIdx = 0;
  /** Place objects tilted to the ground's slope (pitch / roll from the surface). */
  align = false;
  private gizmoBtn: { setIcon(i: string): void; setLabel(t: string): void } | null = null;
  private readonly lastPose = new Map<string, { yaw: number; pitch: number; roll: number; s: number | Vec3 }>();
  private readonly anchorL = new THREE.Vector3();
  private boxesDirty = true;
  private respawnQ: Placed[] = [];
  private refineQ: Placed[] = [];
  private snapshot: Layout | null = null;
  private camSave: { ax: number; y: number; az: number; yaw: number; pitch: number } | null = null;
  private ghostAbs = new Float32Array(Math.max(8, ED.ghostMax) * 3);
  private ghostLocal = new Float32Array(Math.max(8, ED.ghostMax) * 3);
  private ghostN = 0;
  private ghostT = 0;
  private effectsQ: { p: Placed; t: number }[] = [];
  private playT = 0;
  private plays = 0;
  private builds = 0;
  private goingToPlay = false;
  private rewinding = false;
  private nextHandoff: Handoff | null = null;
  private parkCar = false;
  /** Where the last PLAY started (ABSOLUTE x / z, LOCAL y, yaw rad): BUILD parks your car there. */
  private playStart: { ax: number; y: number; az: number; yaw: number } | null = null;
  private readonly tmpH: Handoff = { position: new THREE.Vector3(), velocity: new THREE.Vector3(), yaw: 0, pitch: 0, agl: 0, grounded: true };
  private exitingByUs = false;
  // drag (gizmo)
  private dragging = false;
  private tcDragged = false;
  private dragBefore: LayoutObject[] = [];
  private dragStartBefore: LayoutStart | null = null;
  private readonly dragPos0 = new THREE.Vector3();
  private readonly dragQ0 = new THREE.Quaternion();
  private readonly dragS0 = new THREE.Vector3(1, 1, 1);
  private dragBodies = new Float64Array(7 * 64);
  private dragBodyIdx: number[] = [];
  // pointer / touch
  private mx = -1;
  private my = -1;
  private downX = 0;
  private downY = 0;
  private downBtn = -1;
  private downT = 0;
  private moved = false;
  private looking = false;
  private panning = false;
  private lastX = 0;
  private lastY = 0;
  private readonly touches = new Map<number, { x: number; y: number }>();
  private pinch = { d: 0, x: 0, y: 0 };
  private stickId = -1;
  private stickX = 0;
  private stickY = 0;
  private stickCx = 0;
  private stickCy = 0;
  private stickEl: HTMLDivElement | null = null;
  private knobEl: HTMLDivElement | null = null;
  private rewindEl: HTMLDivElement | null = null;
  private slateEl: HTMLDivElement | null = null;
  private clap: DirectorSound | null = null;
  private offs: (() => void)[] = [];
  private keyOff: (() => void) | null = null;
  // box select / paint placing (mouse drags)
  private boxing = false;
  private boxEl: HTMLDivElement | null = null;
  private painting = false;
  private paintMade: LayoutObject[] = [];
  private readonly paintLast = new THREE.Vector3();
  // phone: press and hold, then drag = box select (nothing armed) / a row of the armed item
  private touchTool: 'none' | 'pending' | 'box' | 'paint' = 'none';
  private holdEl: HTMLDivElement | null = null;
  private holdHints = 0;
  // pad radial palette (hold D-pad ↓)
  private radial: Radial | null = null;
  private ddT = -1;
  private ddCancel = false;
  private radialPage = 0;
  /** A stick already pushed when the wheel opened (you were flying) points nothing until it has been centred once. */
  private radLockL = false;
  private radLockR = false;
  private readonly recent: string[] = [];
  // scripted live edits (`editor scale S over T`…): the selection glides / grows on camera
  private anim: { list: Placed[]; before: LayoutObject[]; t: number; T: number; dp: Vec3; dyaw: number; s1: number | null } | null = null;
  // pad
  private padPrev: boolean[] = [];
  private padMode = false;
  private padGizmo = false;
  private padEditT = 0;
  private padEditBefore: LayoutObject[] | null = null;
  // cursor
  private readonly hit: PickHit = { p: new THREE.Vector3(), obj: null, start: false, dist: 0, ok: false };
  private cursorDirty = true;
  private camPrev = new THREE.Vector3(1e9, 0, 0);
  private statusT = 0;
  private toastOnceScale = false;
  readonly playable: Playable;

  constructor(private readonly ctx: GameContext) {
    this.cam = new EditorCamera(ctx, 'editor');
    this.ops = new PlacedOps(ctx);
    this.hist = new History(() => ED.undoMax);
    this.lib = new Library(ctx, this);
    this.cam.speed = ED.flySpeed;
    this.playable = this.makePlayable();
    const inp = ctx.input;
    const M = ['editor'] as const;
    inp.registerAction('editor.move', { label: 'Editor: move gizmo', keys: ['Digit1', 'Numpad1'], modes: M });
    inp.registerAction('editor.rotate', { label: 'Editor: rotate gizmo', keys: ['Digit2', 'Numpad2'], modes: M });
    inp.registerAction('editor.scale', { label: 'Editor: scale gizmo', keys: ['Digit3', 'Numpad3'], modes: M });
    inp.registerAction('editor.snap', { label: 'Editor: grid snap 1 · 5 · 0.5 m · off', keys: ['KeyG'], modes: M });
    inp.registerAction('editor.rotL', { label: 'Editor: turn left 15°', keys: ['KeyQ'], modes: M });
    inp.registerAction('editor.rotR', { label: 'Editor: turn right 15°', keys: ['KeyE'], modes: M });
    inp.registerAction('editor.delete', { label: 'Editor: delete', keys: ['Delete', 'Backspace'], pad: ['SPECIAL2'], touch: 'r4', modes: M });
    inp.registerAction('editor.dup', { label: 'Editor: duplicate (Ctrl+D)', pad: ['SPECIAL1'], touch: 'r3', modes: M });
    inp.registerAction('editor.undo', { label: 'Editor: undo (Ctrl+Z) · pad hold = redo', pad: ['SPECIAL3'], touch: 'r5', modes: M });
    inp.registerAction('editor.play', { label: 'Editor: PLAY (Enter / F)', pad: ['INTERACT'], touch: 'r6', modes: M });
    inp.registerAction('editor.cancel', { label: 'Editor: drop the tool / deselect (Esc)', pad: ['BRAKE'], modes: M });
    inp.registerAction('editor.palette', { label: 'Editor: search the palette', keys: ['KeyB'], touch: 'r1', modes: M });
    const ui = ctx.ui;
    const E = ['editor'] as const;
    ui.addButton({ id: 'editor.palette', slot: 'r1', label: 'ADD', icon: '➕', modes: E, touchOnly: true, onPress: () => this.palette?.toggleSheet(), active: () => !!this.palette?.sheet });
    this.gizmoBtn = ui.addButton({ id: 'editor.gizmo', slot: 'r2', label: 'MOVE', icon: '↔', modes: E, touchOnly: true, onPress: () => this.cycleGizmo() });
    ui.addButton({ id: 'editor.dup', slot: 'r3', label: 'COPY', icon: '⧉', modes: E, touchOnly: true, action: 'editor.dup' });
    ui.addButton({ id: 'editor.delete', slot: 'r4', label: 'DELETE', icon: '🗑', modes: E, touchOnly: true, action: 'editor.delete' });
    ui.addButton({ id: 'editor.undo', slot: 'r5', label: 'UNDO', icon: '↶', modes: E, touchOnly: true, onPress: () => this.toast(this.undo()), onLongPress: () => this.toast(this.redo()), longPressMs: 450 });
    ui.addButton({ id: 'editor.play', slot: 'r6', label: 'PLAY', icon: '▶', modes: E, touchOnly: true, onPress: () => this.toast(this.play()) });
    ctx.ui.setMoveStick?.('editor', false);
  }

  // ───────────────────────────── lifecycle ─────────────────────────────
  init(): void {
    const { ctx } = this;
    this.overlay = new Overlay(ctx);
    this.overlay.init();
    this.proxy.name = 'editor-proxy';
    this.proxy.userData.owner = 'editor';
    ctx.engine.scene.add(this.proxy);
    this.offs.push(
      ctx.events.on('originShift', ({ delta }) => this.onShift(delta.x, delta.z)),
      // R in PLAY: you go back to where this take started (the scene stays wrecked; ` rewinds it)
      ctx.events.on('carReset', () => {
        if (this.st !== 'play' || ctx.game.mode !== 'car' || !this.playStart) return;
        const s = this.playStart;
        const off = ctx.origin.offset;
        try {
          ctx.vehicle.reset({ position: { x: s.ax - off.x, y: s.y, z: s.az - off.z }, yaw: s.yaw });
          ctx.cameraRig.snap();
        } catch {
          /* no car */
        }
      }),
      ctx.events.on('modeChanged', ({ mode }) => {
        // someone else switched the mode under the editor (a boarding, a reset path): close the build UI cleanly
        if (this.st === 'build' && mode !== 'editor' && !this.exitingByUs) this.leaveBuild(false);
      }),
    );
  }

  get state(): EditorState {
    return this.st;
  }

  get layout(): Layout | null {
    return this.lay;
  }

  get phone(): boolean {
    return this.ctx.quality.isMobile || (typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches);
  }

  cap(): number {
    return this.ctx.quality.isMobile ? ED.capPhone : ED.capDesktop;
  }

  count(): number {
    return this.lay?.objects.length ?? 0;
  }

  private anchor(): THREE.Vector3 {
    const a = this.lay?.world.anchor;
    const off = this.ctx.origin.offset;
    return a ? this.anchorL.set(a.ax - off.x, a.ay, a.az - off.z) : this.anchorL.set(0, 0, 0);
  }

  /** For the god-menu toggle (its errors). */
  toastPublic(text: string): void {
    this.toast(text, 2200);
  }

  private toast(text: string, ms = 1600): void {
    if (!text) return;
    this.ctx.events.emit('toast', { text: text.replace(/^error: /, '⚠ '), ms });
  }

  // ───────────────────────────── the playable ─────────────────────────────
  private makePlayable(): Playable {
    const self = this;
    const focus = new THREE.Vector3();
    return {
      id: 'editor',
      mode: 'editor',
      enter(h) {
        self.enterBuild(h);
      },
      exit() {
        return self.exitBuild();
      },
      place(h) {
        // teleports (G02) and Become hand-offs move the camera
        self.cam.pos.copy(h.position);
        self.cam.pos.y += h.grounded ? 2.5 : 0;
        if (Number.isFinite(h.yaw)) self.cam.yaw = h.yaw;
      },
      handoff(out) {
        if (self.nextHandoff) {
          const n = self.nextHandoff;
          out.position.copy(n.position);
          out.velocity.copy(n.velocity);
          out.yaw = n.yaw;
          out.pitch = n.pitch;
          out.agl = n.agl;
          out.grounded = n.grounded;
          return out;
        }
        return self.cameraHandoff(out);
      },
      get focus() {
        return self.st === 'build' ? focus.copy(self.cam.pos) : null;
      },
      explode() {
        self.toast('💥 X works in PLAY: press Enter (or ▶) first', 1800);
      },
      reset() {
        self.toast('↺ R resets you in PLAY · ` (or ⏸ BUILD) puts the scene back', 1800);
      },
      interact() {
        self.toast(self.play());
        return true;
      },
      crashed: false,
    };
  }

  /** The camera as a hand-off: on the ground under it (cars), facing where it looks. */
  private cameraHandoff(out: Handoff): Handoff {
    const c = this.cam;
    const g = c.ground(c.pos.x, c.pos.z);
    out.position.copy(c.pos);
    out.velocity.set(0, 0, 0);
    out.yaw = c.yaw;
    out.pitch = 0;
    out.agl = Math.max(0, c.pos.y - g);
    out.grounded = out.agl < 3;
    return out;
  }

  // ───────────────────────────── open / close ─────────────────────────────
  /** `editor on`: start (or resume) a layout session in BUILD. */
  open(): string {
    const { ctx } = this;
    if (this.st === 'build') return 'the editor is already open (BUILD)';
    if (this.st === 'play') return this.build();
    if (ctx.game.state !== 'driving') ctx.game.play();
    if (ctx.game.state !== 'driving') return `error: the editor opens in the game (state ${ctx.game.state})`;
    if (!this.lay) this.newSession();
    const r = this.becomeEditor();
    return r.startsWith('error') ? r : `editor on: BUILD · ${this.count()} object${this.count() === 1 ? '' : 's'} · place with the palette or "put <type> ahead 30"`;
  }

  /** `editor off`: close the editor; the build stays in the world, live. */
  close(): string {
    if (this.st === 'off') return 'the editor is closed';
    if (this.st === 'play') {
      this.st = 'off';
      this.palette?.setMode('off');
      return 'editor off (you keep playing; "editor on" brings BUILD back)';
    }
    // become your car where the camera is (the build stays, unfrozen)
    const r = this.becomePlayable(this.lay?.start?.playable ?? 'car', this.cameraHandoff({ position: new THREE.Vector3(), velocity: new THREE.Vector3(), yaw: 0, pitch: 0, agl: 0, grounded: true }), false);
    return r.startsWith('error') ? r : 'editor off: your build stays in the world (live)';
  }

  toggle(): string {
    if (this.st === 'build') return this.play();
    if (this.st === 'play') return this.build();
    return this.open();
  }

  private newSession(): void {
    const { ctx } = this;
    const h = ctx.control.handoff();
    const off = ctx.origin.offset;
    const flat = ctx.features.flatworld?.active ? ctx.features.flatworld.kind : null;
    const g = this.cam.ground(h.position.x, h.position.z);
    this.lay = newLayout(`layout ${new Date().toISOString().slice(5, 16).replace('T', ' ')}`, h.position.x + off.x, g, h.position.z + off.z, CONFIG.game.seed, flat);
    this.placed.length = 0;
    this.byId.clear();
    this.nextId = 1;
    this.hist.clear();
    this.snapshot = null;
    this.camSave = null;
    this.ghostN = 0;
    this.overlay?.hideGhost();
  }

  private becomeEditor(): string {
    const { ctx } = this;
    const ctl = ctx.control as unknown as { becomeNow?: (id: string, o?: unknown) => string };
    try {
      const r = ctl.becomeNow ? ctl.becomeNow('editor') : (void ctx.control.become('editor'), 'ok');
      return r ?? 'ok';
    } catch (err) {
      reportError('[editor] become editor threw', err);
      return 'error: the editor could not take control';
    }
  }

  /** Become a playable at a hand-off (PLAY start / editor off). */
  private becomePlayable(id: string, h: Handoff, toPlay: boolean): string {
    const { ctx } = this;
    const def = registry.playable(id) ?? registry.playables().find((p) => p.id.endsWith('.' + id) || p.id.startsWith(id + '.'));
    const pid = def?.id ?? 'car';
    this.nextHandoff = h;
    this.goingToPlay = toPlay;
    this.exitingByUs = true;
    let r = '';
    try {
      const ctl = ctx.control as unknown as { becomeNow?: (id: string, o?: unknown) => string };
      r = ctl.becomeNow ? ctl.becomeNow(pid) : (void ctx.control.become(pid), 'ok');
    } catch (err) {
      reportError('[editor] become threw', err);
      r = 'error: could not become ' + pid;
    } finally {
      this.nextHandoff = null;
      this.goingToPlay = false;
      this.exitingByUs = false;
    }
    return r ?? 'ok';
  }

  /** The playable's enter(): BUILD starts (a fresh open, or the way back from PLAY). */
  private enterBuild(h: Handoff): void {
    const { ctx } = this;
    const fromPlay = this.st === 'play' || this.rewinding;
    if (!this.lay) this.newSession(); // `become editor` from the Become menu
    this.st = 'build';
    this.ensureUi();
    ctx.cameraRig.yield?.('editor', true);
    try {
      if (document.pointerLockElement) document.exitPointerLock?.(); // the mouse is a pointer again (on foot / hero locked it)
    } catch {
      /* unsupported */
    }
    this.cam.blendIn = fromPlay ? 0 : 0.45;
    // camera: where you left it (BUILD after PLAY), else the view on screen
    if (this.camSave) {
      const off = ctx.origin.offset;
      this.cam.start({ pos: _v.set(this.camSave.ax - off.x, this.camSave.y, this.camSave.az - off.z), yaw: this.camSave.yaw, pitch: this.camSave.pitch });
    } else {
      this.cam.start();
      // a little higher and looking down a bit when the view was the low chase camera
      const g = this.cam.ground(this.cam.pos.x, this.cam.pos.z);
      if (this.cam.pos.y - g < 6) this.cam.pos.y = g + 6;
      if (this.cam.pitch > -0.25) this.cam.pitch = -0.3;
    }
    void h;
    document.getElementById('ui-root')?.classList.add('g06-editor');
    this.palette?.setMode('build');
    this.overlay?.setVisible(true);
    this.listen(true);
    this.padPrev.length = 0;
    this.cursorDirty = true;
    this.boxesDirty = true;
    if (fromPlay) {
      this.rewindAll();
    } else {
      // (re)open: the layout is the truth: respawn everything frozen
      this.queueRespawnAll();
    }
    this.syncGizmo();
    ctx.events.emit('editor.state', { state: 'build' });
  }

  /** The playable's exit(): to PLAY (goingToPlay) or closing. Returns the hand-off. */
  private exitBuild(): Handoff {
    const out: Handoff = { position: new THREE.Vector3(), velocity: new THREE.Vector3(), yaw: 0, pitch: 0, agl: 0, grounded: true };
    this.playable.handoff(out);
    this.leaveBuild(this.goingToPlay);
    return out;
  }

  /** Tear down BUILD: to PLAY (objects go live, effects arm) or closed (objects go live, session stays). */
  private leaveBuild(toPlay: boolean): void {
    const { ctx } = this;
    if (this.st !== 'build') return;
    this.finishAnim();
    this.flushRespawn();
    this.commitPadEdit();
    if (this.dragging) this.endDrag();
    this.st = toPlay ? 'play' : 'off';
    this.dropGestures();
    this.listen(false);
    this.tc?.detach();
    if (this.tcHelper) this.tcHelper.visible = false;
    this.overlay?.setVisible(false);
    this.overlay?.cursor(0, 0, 0, 0, 0, 0, 0, -1);
    this.cam.stop(0);
    ctx.cameraRig.yield?.('editor', false);
    document.getElementById('ui-root')?.classList.remove('g06-editor');
    this.palette?.setMode(toPlay ? 'play' : 'off');
    this.palette?.showCross(false);
    // everything placed goes live
    const anchor = this.anchor();
    this.effectsQ.length = 0;
    for (const p of this.placed) {
      if (p.effect) {
        const d = Number((p.o.o as { delay?: number } | undefined)?.delay);
        this.effectsQ.push({ p, t: Number.isFinite(d) && d >= 0 ? d : ED.effectDelay });
        continue;
      }
      if (p.spawned) this.ops.freeze(p, false);
      else if (!p.pending) this.ops.spawn(p, anchor, false);
    }
    if (!toPlay) this.effectsQ.length = 0; // closing: effects stay markers (nothing fires)
    ctx.events.emit('editor.state', { state: this.st });
  }

  // ───────────────────────────── PLAY / BUILD ─────────────────────────────
  play(): string {
    const { ctx } = this;
    if (this.st === 'play') return this.build();
    if (this.st !== 'build') {
      if (!this.lay) return 'error: no layout yet: "editor on" first';
      return 'error: open the editor first ("editor on")';
    }
    if (!this.lay) return 'error: no layout';
    this.finishAnim();
    this.flushRespawn();
    this.snapshot = cloneLayout(this.lay);
    const off = ctx.origin.offset;
    this.camSave = { ax: this.cam.pos.x + off.x, y: this.cam.pos.y, az: this.cam.pos.z + off.z, yaw: this.cam.yaw, pitch: this.cam.pitch };
    const h = this.startHandoff();
    this.playStart = { ax: h.position.x + off.x, y: h.position.y, az: h.position.z + off.z, yaw: h.yaw };
    const id = this.lay.start?.playable ?? 'car';
    const r = this.becomePlayable(id, h, true);
    if (r.startsWith('error')) return r;
    if ((this.state as EditorState) !== 'play') {
      // the playable refused / the mode did not change: stay in BUILD
      return `error: could not start the take (${r})`;
    }
    this.playT = 0;
    this.ghostN = 0;
    this.ghostT = 0;
    this.plays++;
    this.overlay?.hideGhost();
    this.slate();
    ctx.events.emit('editor.play', { objects: this.count(), playable: id });
    return `▶ PLAY as ${id}: ${this.count()} object${this.count() === 1 ? '' : 's'} live · \` or "build" puts everything back`;
  }

  build(): string {
    const { ctx } = this;
    if (this.st === 'build') return 'already in BUILD';
    if (!this.lay) return 'error: no layout ("editor on" starts one)';
    if (ctx.game.state !== 'driving') ctx.game.play();
    this.rewinding = true;
    this.exitingByUs = true;
    let r: string;
    try {
      r = this.becomeEditor();
    } finally {
      this.rewinding = false;
      this.exitingByUs = false;
    }
    if (r.startsWith('error')) return r;
    this.builds++;
    return `⏸ BUILD: rewound ${this.count()} object${this.count() === 1 ? '' : 's'}, camera where you left it${this.ghostN > 1 ? ', last run as a ghost' : ''}`;
  }

  /** Where PLAY drops you: the start marker, else the camera (on the ground under it). */
  private startHandoff(): Handoff {
    const h: Handoff = { position: new THREE.Vector3(), velocity: new THREE.Vector3(), yaw: 0, pitch: 0, agl: 0, grounded: true };
    const s = this.lay?.start;
    if (s) {
      const a = this.anchor();
      h.position.set(a.x + s.p[0], a.y + s.p[1], a.z + s.p[2]);
      h.yaw = s.yaw * DEG;
      const g = this.cam.ground(h.position.x, h.position.z);
      h.agl = Math.max(0, h.position.y - g);
      h.grounded = h.agl < 0.4; // on a deck / ramp / roof: placed at that height
      const v = s.speed ?? 0;
      if (v) h.velocity.set(Math.sin(h.yaw) * v, 0, Math.cos(h.yaw) * v);
      return h;
    }
    this.cameraHandoff(h);
    if (h.agl < 30) {
      // drive off from under the camera
      const sp = this.surfaceAt(h.position.x, h.position.z, h.position.y);
      h.position.y = sp;
      h.agl = Math.max(0, sp - this.cam.ground(h.position.x, h.position.z));
      h.grounded = h.agl < 0.4;
    }
    return h;
  }

  /** BUILD after PLAY: despawn every live instance, respawn the snapshot, the ghost of the run, the rewind flash. */
  private rewindAll(): void {
    const { ctx } = this;
    if (this.snapshot) this.applyLayout(this.snapshot, false);
    this.effectsQ.length = 0;
    try {
      ctx.fx.clearAll();
    } catch {
      /* fx */
    }
    // the ghost of the last run
    const n = this.ghostN;
    if (n > 1 && ED.ghostHz > 0 && ctx.quality.level !== 'low') {
      const off = ctx.origin.offset;
      for (let i = 0; i < n; i++) {
        this.ghostLocal[i * 3] = this.ghostAbs[i * 3] - off.x;
        this.ghostLocal[i * 3 + 1] = this.ghostAbs[i * 3 + 1];
        this.ghostLocal[i * 3 + 2] = this.ghostAbs[i * 3 + 2] - off.z;
      }
      this.overlay?.setGhost(this.ghostLocal, n);
    }
    this.parkCar = (this.lay?.start?.playable ?? 'car') === 'car';
    // painted crowds (G05) stand back up where they were painted: the next take hits the same wall of people
    try {
      const cb = ctx.features.crowdbrush;
      if (cb && cb.count().strokes > 0) cb.restore();
    } catch {
      /* crowd brush off */
    }
    this.flashRewind();
  }

  /** PLAY: a clapperboard "TAKE n" slate + the clap (F03's sound). */
  private slate(): void {
    const el = this.slateEl;
    if (el && !this.ctx.engine.filming) {
      el.innerHTML = '';
      const top = document.createElement('div');
      top.className = 'ed-sl-top';
      const body = document.createElement('div');
      body.className = 'ed-sl-body';
      body.textContent = `TAKE ${this.plays}`;
      const sub = document.createElement('div');
      sub.className = 'ed-sl-sub';
      sub.textContent = `${this.lay?.name ?? 'layout'} · ${this.count()} object${this.count() === 1 ? '' : 's'}`;
      body.append(sub);
      el.append(top, body);
      el.classList.remove('go');
      void el.offsetWidth;
      el.classList.add('go');
    }
    try {
      this.clap ??= new DirectorSound(this.ctx);
      this.clap.slate();
    } catch {
      /* audio not ready */
    }
  }

  private flashRewind(): void {
    const el = this.rewindEl;
    if (!el) return;
    el.classList.remove('go');
    void el.offsetWidth; // restart the animation
    el.classList.add('go');
  }

  // ───────────────────────────── layout ⇄ world ─────────────────────────────
  /** Replace the session's layout (load / rewind): despawn what is there, build Placed records, queue the respawn. */
  applyLayout(l: Layout, resetHistory: boolean): void {
    for (const p of this.placed) this.ops.despawn(p);
    this.placed.length = 0;
    this.byId.clear();
    this.sel.length = 0;
    this.startSel = false;
    this.respawnQ.length = 0;
    this.refineQ.length = 0;
    this.lay = cloneLayout(l);
    let max = 0;
    for (const o of this.lay.objects) {
      const p = makePlaced(o);
      this.placed.push(p);
      this.byId.set(o.id, p);
      max = Math.max(max, o.id);
    }
    this.nextId = max + 1;
    if (resetHistory) this.hist.clear();
    this.queueRespawnAll();
    this.syncGizmo();
  }

  private queueRespawnAll(): void {
    this.respawnQ.length = 0;
    const a = this.anchor();
    for (const p of this.placed) {
      this.ops.despawn(p);
      if (p.measured && p.tAt === p.o.t) this.ops.fitBounds(p, a); // keep the real size while it respawns
      else this.ops.measureDefault(p, a);
      this.respawnQ.push(p);
    }
    // nearest first (what you look at appears first)
    const c = this.cam.pos;
    this.respawnQ.sort((x, y) => dist2(y, c) - dist2(x, c)); // popped from the end
    this.boxesDirty = true;
  }

  private stepRespawn(budgetMs: number): void {
    if (!this.respawnQ.length) {
      if (this.parkCar) this.doParkCar();
      return;
    }
    const t0 = performance.now();
    const a = this.anchor();
    while (this.respawnQ.length && performance.now() - t0 < budgetMs) {
      const p = this.respawnQ.pop()!;
      if (!this.byId.has(p.o.id)) continue;
      this.spawnPlaced(p, a, this.st !== 'play');
    }
    this.boxesDirty = true;
  }

  private flushRespawn(): void {
    if (this.respawnQ.length) this.stepRespawn(1e9);
  }

  private spawnPlaced(p: Placed, a: THREE.Vector3, frozen: boolean): void {
    this.ops.spawn(p, a, frozen);
    if (p.refine > 0) this.refineQ.push(p);
  }

  /** BUILD: your car waits at the start, repaired (the next take starts clean). */
  private doParkCar(): void {
    this.parkCar = false;
    const { ctx } = this;
    const s = this.playStart;
    if (!s || !ctx.vehicle.active) return;
    const off = ctx.origin.offset;
    try {
      ctx.vehicle.reset({ position: { x: s.ax - off.x, y: s.y, z: s.az - off.z }, yaw: s.yaw });
    } catch {
      /* no car */
    }
  }

  // ───────────────────────────── edits ─────────────────────────────
  /** Add objects (records get fresh ids), spawn them frozen, select them. Returns the new Placed list. */
  addObjects(objs: LayoutObject[], record = true, select = true): Placed[] {
    if (!this.lay) return [];
    const room = this.cap() - this.lay.objects.length;
    if (room <= 0) {
      this.toast(`⚠ The layout is full (${this.cap()} objects)`);
      return [];
    }
    if (objs.length > room) objs = objs.slice(0, room);
    const made: Placed[] = [];
    const a = this.anchor();
    for (const src of objs) {
      const o = cloneObj(src);
      if (!o.id || this.byId.has(o.id)) o.id = this.nextId++;
      else this.nextId = Math.max(this.nextId, o.id + 1);
      this.lay.objects.push(o);
      const p = makePlaced(o);
      this.placed.push(p);
      this.byId.set(o.id, p);
      this.ops.measureDefault(p, a);
      made.push(p);
    }
    // a few at once spawn now, big batches through the time-sliced queue
    if (made.length <= 6) for (const p of made) this.spawnPlaced(p, a, this.st !== 'play');
    else for (let i = made.length - 1; i >= 0; i--) this.respawnQ.push(made[i]);
    if (record) this.hist.push({ kind: 'add', objs: made.map((p) => p.o) });
    if (select && this.st === 'build') this.select(made, false);
    this.boxesDirty = true;
    return made;
  }

  removeObjects(ids: number[], record = true): number {
    if (!this.lay) return 0;
    const gone: LayoutObject[] = [];
    for (const id of ids) {
      const p = this.byId.get(id);
      if (!p) continue;
      this.ops.despawn(p);
      this.byId.delete(id);
      const i = this.placed.indexOf(p);
      if (i >= 0) this.placed.splice(i, 1);
      const j = this.lay.objects.indexOf(p.o);
      if (j >= 0) this.lay.objects.splice(j, 1);
      gone.push(p.o);
    }
    if (!gone.length) return 0;
    this.sel = this.sel.filter((p) => this.byId.has(p.o.id));
    if (record) this.hist.push({ kind: 'remove', objs: gone });
    this.syncGizmo();
    this.boxesDirty = true;
    return gone.length;
  }

  /** Make objects look like these records (by id) and respawn them. */
  private setObjects(recs: LayoutObject[]): void {
    const a = this.anchor();
    for (const r of recs) {
      const p = this.byId.get(r.id);
      if (!p) continue;
      const o = p.o;
      o.t = r.t;
      o.p = [r.p[0], r.p[1], r.p[2]];
      o.r = [r.r[0], r.r[1], r.r[2]];
      o.s = Array.isArray(r.s) ? [r.s[0], r.s[1], r.s[2]] : r.s;
      if (r.o) o.o = { ...r.o };
      else delete o.o;
      if (r.g !== undefined) o.g = r.g;
      else delete o.g;
      this.respawnOne(p, a);
    }
    this.syncGizmo();
    this.boxesDirty = true;
  }

  private respawnOne(p: Placed, a: THREE.Vector3): void {
    // owners with setPose (+ setScale) take the edit live; anything else (or a new type / params) respawns
    if (this.ops.live(p, a, false)) {
      this.ops.fitBounds(p, a);
      if (p.refine <= 0) this.refineQ.push(p);
      p.refine = 2;
      return;
    }
    this.spawnPlaced(p, a, this.st !== 'play');
  }

  private applyOp(op: EditOp, forward: boolean): void {
    switch (op.kind) {
      case 'add':
        if (forward) this.addObjects(op.objs, false, false);
        else this.removeObjects(op.objs.map((o) => o.id), false);
        break;
      case 'remove':
        if (forward) this.removeObjects(op.objs.map((o) => o.id), false);
        else this.addObjects(op.objs, false, false);
        break;
      case 'change':
        this.setObjects(forward ? op.after : op.before);
        break;
      case 'start':
        if (this.lay) {
          const s = forward ? op.after : op.before;
          if (s) this.lay.start = { ...s, p: [s.p[0], s.p[1], s.p[2]] };
          else delete this.lay.start;
        }
        this.boxesDirty = true;
        this.syncGizmo();
        break;
    }
  }

  undo(): string {
    if (this.st !== 'build') return 'error: undo works in BUILD';
    this.finishAnim();
    const op = this.hist.undo();
    if (!op) return 'nothing to undo';
    this.applyOp(op, false);
    return `↶ undo ${opLabel(op)}`;
  }

  redo(): string {
    if (this.st !== 'build') return 'error: redo works in BUILD';
    this.finishAnim();
    const op = this.hist.redo();
    if (!op) return 'nothing to redo';
    this.applyOp(op, true);
    return `↷ redo ${opLabel(op)}`;
  }

  duplicate(): string {
    if (this.st !== 'build') return 'error: duplicate works in BUILD';
    if (!this.sel.length) return 'error: select something to duplicate';
    const step = Math.max(this.snapStep() || 0, ED.dupOffset);
    // to the camera's right
    const rx = -Math.cos(this.cam.yaw) * step;
    const rz = Math.sin(this.cam.yaw) * step;
    const copies = this.sel.map((p) => {
      const o = cloneObj(p.o);
      o.id = 0;
      o.p = [round3(o.p[0] + rx), o.p[1], round3(o.p[2] + rz)];
      return o;
    });
    const made = this.addObjects(copies);
    return `⧉ duplicated ${made.length}`;
  }

  removeSelected(): string {
    if (this.st !== 'build') return 'error: delete works in BUILD';
    if (this.startSel && !this.sel.length) {
      if (this.lay?.start) {
        this.hist.push({ kind: 'start', before: this.lay.start, after: null });
        delete this.lay.start;
      }
      this.startSel = false;
      this.syncGizmo();
      this.boxesDirty = true;
      return '🗑 start marker removed (PLAY starts under the camera)';
    }
    if (!this.sel.length) return 'error: select something to delete';
    const n = this.removeObjects(this.sel.map((p) => p.o.id));
    return `🗑 deleted ${n}`;
  }

  clear(): string {
    if (!this.lay) return 'nothing to clear';
    const n = this.lay.objects.length;
    if (this.st === 'build') {
      this.removeObjects(this.lay.objects.map((o) => o.id));
    } else {
      for (const p of this.placed) this.ops.despawn(p);
      this.placed.length = 0;
      this.byId.clear();
      this.lay.objects.length = 0;
      this.hist.clear();
    }
    this.respawnQ.length = 0;
    this.overlay?.hideGhost();
    this.ghostN = 0;
    return `🧹 cleared ${n} object${n === 1 ? '' : 's'}`;
  }

  /** A fresh empty layout here (the old one stays in the saves if you saved it). */
  fresh(): string {
    for (const p of this.placed) this.ops.despawn(p);
    this.newSession();
    if (this.st === 'build') {
      this.sel.length = 0;
      this.startSel = false;
      this.syncGizmo();
      this.boxesDirty = true;
    }
    return '🆕 new empty layout';
  }

  // ───────────────────────────── selection + gizmo ─────────────────────────────
  select(list: Placed[], add: boolean): void {
    if (!add) this.sel = [];
    for (const p of list) {
      const i = this.sel.indexOf(p);
      if (i >= 0 && add) this.sel.splice(i, 1);
      else if (i < 0) this.sel.push(p);
    }
    if (list.length || !add) this.startSel = false;
    this.syncGizmo();
    this.boxesDirty = true;
  }

  private selectStart(): void {
    this.sel = [];
    this.startSel = !!this.lay?.start;
    this.syncGizmo();
    this.boxesDirty = true;
  }

  private ensureTc(): void {
    if (this.tc) return;
    const { ctx } = this;
    try {
      const tc = new TransformControls(ctx.engine.camera, ctx.engine.renderer.domElement);
      tc.setSpace('world');
      const helper = tc.getHelper();
      helper.name = 'editor-gizmo';
      helper.userData.owner = 'editor';
      helper.userData.noOriginShift = true; // it follows the proxy every frame
      ctx.engine.scene.add(helper);
      tc.addEventListener('mouseDown', () => this.beginDrag());
      tc.addEventListener('objectChange', () => this.onDrag());
      tc.addEventListener('mouseUp', () => this.endDrag());
      this.tc = tc;
      this.tcHelper = helper;
      // the gizmo's few programs (basic mesh / line) compile now, not on the first selection
      const mats = new Map<string, WarmItem>();
      helper.traverse((x) => {
        const m = (x as THREE.Mesh).material as THREE.Material | undefined;
        if (!m || Array.isArray(m)) return;
        const line = !!(x as THREE.Line).isLine;
        const key = `${m.type}:${line}:${m.transparent}:${m.depthTest}`;
        if (!mats.has(key)) mats.set(key, line ? { material: m, line: true } : { material: m });
      });
      warmMaterials(ctx, [...mats.values()]);
    } catch (err) {
      reportError('[editor] TransformControls failed', err);
    }
  }

  /** Put the gizmo on the selection (or the start marker), mode + snaps + size. */
  syncGizmo(): void {
    const tc = this.tc;
    this.palette?.sync();
    if (!tc) return;
    const on = this.st === 'build' && (this.sel.length > 0 || this.startSel) && !this.padGizmoBlocks();
    if (!on) {
      tc.detach();
      if (this.tcHelper) this.tcHelper.visible = false;
      return;
    }
    const a = this.anchor();
    if (this.startSel && this.lay?.start) {
      const s = this.lay.start;
      this.proxy.position.set(a.x + s.p[0], a.y + s.p[1], a.z + s.p[2]);
      this.proxy.quaternion.setFromAxisAngle(THREE.Object3D.DEFAULT_UP, s.yaw * DEG);
      this.proxy.scale.set(1, 1, 1);
    } else if (this.sel.length === 1) {
      const o = this.sel[0].o;
      this.proxy.position.set(a.x + o.p[0], a.y + o.p[1], a.z + o.p[2]);
      quatOf(o, this.proxy.quaternion);
      const s = o.s;
      if (Array.isArray(s)) this.proxy.scale.set(s[0], s[1], s[2]);
      else this.proxy.scale.setScalar(s);
    } else {
      _v.set(0, 0, 0);
      for (const p of this.sel) _v.add(_w.set(p.o.p[0], p.o.p[1], p.o.p[2]));
      _v.multiplyScalar(1 / this.sel.length);
      this.proxy.position.set(a.x + _v.x, a.y + _v.y, a.z + _v.z);
      this.proxy.quaternion.identity();
      this.proxy.scale.set(1, 1, 1);
    }
    this.proxy.updateMatrixWorld(true);
    const mode = this.startSel && this.gm === 'scale' ? 'move' : this.gm;
    tc.setMode(mode === 'move' ? 'translate' : mode);
    const yawOnly = mode === 'rotate' && (this.startSel || !this.sel.every((p) => p.h?.rotated || p.h?.setPose));
    tc.showX = !yawOnly;
    tc.showZ = !yawOnly;
    tc.showY = true;
    const step = this.snapStep();
    tc.setTranslationSnap(step > 0 ? step : null);
    tc.setRotationSnap(step > 0 ? ED.rotSnapDeg * DEG : null);
    tc.setScaleSnap(step > 0 ? 0.05 : null);
    tc.setSize(this.phone ? ED.gizmoSizePhone : ED.gizmoSize);
    if (tc.object !== this.proxy) tc.attach(this.proxy);
    if (this.tcHelper) this.tcHelper.visible = true;
  }

  private padGizmoBlocks(): boolean {
    return false;
  }

  setGizmo(m: GizmoMode): void {
    this.gm = m;
    this.gizmoBtn?.setIcon(m === 'move' ? '↔' : m === 'rotate' ? '⟳' : '⤢');
    this.gizmoBtn?.setLabel(m === 'move' ? 'MOVE' : m === 'rotate' ? 'ROTATE' : 'SCALE');
    if (m === 'scale' && !this.toastOnceScale && this.sel.length && !this.sel.some((p) => p.h?.scaled)) {
      this.toastOnceScale = true;
      this.toast('⤢ Scale is stored in the layout; things that can grow show it (more every day)', 2600);
    }
    this.syncGizmo();
  }

  cycleGizmo(): void {
    this.setGizmo(this.gm === 'move' ? 'rotate' : this.gm === 'rotate' ? 'scale' : 'move');
    this.toast(this.gm === 'move' ? '↔ Move' : this.gm === 'rotate' ? '⟳ Rotate' : '⤢ Scale', 900);
  }

  private beginDrag(): void {
    this.tcDragged = true;
    this.dragging = true;
    this.dragPos0.copy(this.proxy.position);
    this.dragQ0.copy(this.proxy.quaternion);
    this.dragS0.copy(this.proxy.scale);
    this.dragBefore = this.sel.map((p) => cloneObj(p.o));
    this.dragStartBefore = this.startSel && this.lay?.start ? { ...this.lay.start, p: [...this.lay.start.p] as Vec3 } : null;
    // bodies' poses for the live preview
    let need = 0;
    for (const p of this.sel) need += p.bodies.length * 7;
    if (this.dragBodies.length < need) this.dragBodies = new Float64Array(need + 64);
    this.dragBodyIdx.length = 0;
    let k = 0;
    for (const p of this.sel) {
      this.dragBodyIdx.push(k);
      k = this.ops.storeBodies(p, this.dragBodies, k);
    }
  }

  /** Live: records follow the proxy, bodies follow (preview), boxes redraw. */
  private onDrag(): void {
    if (!this.dragging) return;
    const a = this.anchor();
    _q.copy(this.dragQ0).invert().premultiply(this.proxy.quaternion); // dq = q · q0⁻¹
    _d.subVectors(this.proxy.position, this.dragPos0);
    if (this.startSel && this.dragStartBefore && this.lay?.start) {
      const s = this.lay.start;
      s.p = [round3(this.proxy.position.x - a.x), round3(this.proxy.position.y - a.y), round3(this.proxy.position.z - a.z)];
      _e.setFromQuaternion(this.proxy.quaternion, 'YXZ');
      s.yaw = round1(_e.y / DEG);
      this.boxesDirty = true;
      return;
    }
    const single = this.sel.length === 1;
    for (let i = 0; i < this.sel.length; i++) {
      const p = this.sel[i];
      const b = this.dragBefore[i];
      if (!b) continue;
      // position: rotate about the pivot, then translate
      _v.set(a.x + b.p[0] - this.dragPos0.x, a.y + b.p[1] - this.dragPos0.y, a.z + b.p[2] - this.dragPos0.z).applyQuaternion(_q).add(this.dragPos0).add(_d);
      p.o.p = [round3(_v.x - a.x), round3(_v.y - a.y), round3(_v.z - a.z)];
      // rotation
      quatOf(b, _q2).premultiply(_q);
      _e.setFromQuaternion(_q2, 'YXZ');
      p.o.r = [round1(_e.y / DEG), round1(-_e.x / DEG), round1(_e.z / DEG)];
      // scale (single selection: the proxy carries it)
      if (single && this.gm === 'scale') {
        const sx = clampScale(this.proxy.scale.x, ED.scaleMin, ED.scaleMax);
        const sy = clampScale(this.proxy.scale.y, ED.scaleMin, ED.scaleMax);
        const sz = clampScale(this.proxy.scale.z, ED.scaleMin, ED.scaleMax);
        p.o.s = Math.abs(sx - sy) < 1e-3 && Math.abs(sx - sz) < 1e-3 ? round2(sx) : [round2(sx), round2(sy), round2(sz)];
      }
      // live: owners with setPose / setScale follow the gizmo exactly; others get their bodies moved rigidly
      if (!this.ops.live(p, a, true) && p.bodies.length) this.ops.previewMove(p, this.dragPos0, _q, _d, this.dragBodies, this.dragBodyIdx[i] ?? 0);
      this.ops.fitBounds(p, a);
    }
    this.boxesDirty = true;
  }

  private endDrag(): void {
    if (!this.dragging) return;
    this.dragging = false;
    if (this.startSel && this.dragStartBefore && this.lay?.start) {
      this.hist.push({ kind: 'start', before: this.dragStartBefore, after: this.lay.start });
      this.dragStartBefore = null;
      this.syncGizmo();
      return;
    }
    const after = this.sel.map((p) => cloneObj(p.o));
    let changed = false;
    for (let i = 0; i < after.length; i++) if (!sameObj(after[i], this.dragBefore[i])) changed = true;
    if (!changed) return;
    this.hist.push({ kind: 'change', before: this.dragBefore, after });
    for (const p of this.sel) {
      this.lastPose.set(p.o.t, { yaw: p.o.r[0], pitch: p.o.r[1], roll: p.o.r[2], s: p.o.s });
    }
    const a = this.anchor();
    for (const p of this.sel) this.respawnOne(p, a);
    this.syncGizmo();
    this.boxesDirty = true;
  }

  /** Q / E: turn the selection (or the armed type's next placement) by ±15°. */
  private turn(deg: number): void {
    if (this.st !== 'build') return;
    if (this.startSel && this.lay?.start) {
      const before = { ...this.lay.start, p: [...this.lay.start.p] as Vec3 };
      this.lay.start.yaw = round1(this.lay.start.yaw + deg);
      this.hist.push({ kind: 'start', before, after: this.lay.start });
      this.syncGizmo();
      this.boxesDirty = true;
      return;
    }
    if (!this.sel.length) {
      if (this.armedId && this.armedId !== START_ID) {
        const lp = this.lastPose.get(this.armedId) ?? { yaw: this.defaultYawDeg(), pitch: 0, roll: 0, s: 1 };
        lp.yaw = round1(lp.yaw + deg);
        this.lastPose.set(this.armedId, lp);
        this.cursorDirty = true;
      }
      return;
    }
    const before = this.sel.map((p) => cloneObj(p.o));
    const a = this.anchor();
    for (const p of this.sel) {
      p.o.r = [round1(p.o.r[0] + deg), p.o.r[1], p.o.r[2]];
      this.lastPose.set(p.o.t, { yaw: p.o.r[0], pitch: p.o.r[1], roll: p.o.r[2], s: p.o.s });
      this.respawnOne(p, a);
    }
    this.hist.push({ kind: 'change', before, after: this.sel.map((p) => cloneObj(p.o)) });
    this.syncGizmo();
    this.boxesDirty = true;
  }

  // ───────────────────────────── snapping ─────────────────────────────
  snapStep(): number {
    const steps = ED.snapSteps;
    return this.snapIdx >= 0 && this.snapIdx < steps.length ? steps[this.snapIdx] : 0;
  }

  snapCycle(): void {
    const n = ED.snapSteps.length;
    this.snapIdx = this.snapIdx >= n - 1 ? -1 : this.snapIdx + 1;
    this.toast(this.snapStep() ? `# Grid snap ${this.snapStep()} m` : '# Grid snap off', 900);
    this.syncGizmo();
    this.cursorDirty = true;
  }

  snapLabel(): string {
    const s = this.snapStep();
    return s ? `${s} m` : 'off';
  }

  /** Snap a LOCAL point's x / z to the grid (anchored to the layout anchor). */
  private snapPoint(p: THREE.Vector3): void {
    const s = this.snapStep();
    if (!s) return;
    const a = this.anchor();
    p.x = a.x + Math.round((p.x - a.x) / s) * s;
    p.z = a.z + Math.round((p.z - a.z) / s) * s;
  }

  // ───────────────────────────── picking ─────────────────────────────
  /** Ground / deck / roof height at (x, z) under `from` (LOCAL), placed objects' tops included. */
  surfaceAt(x: number, z: number, from: number): number {
    const { ctx } = this;
    let best = this.cam.ground(x, z);
    try {
      _o.set(x, from + 3, z);
      const r = ctx.physics.raycast(_o, _down, from + 3 - best + 2, groups(G.ALL, G.WORLD));
      if (r) best = Math.max(best, _o.y - r.toi);
    } catch {
      /* physics */
    }
    return best;
  }

  /** Ray from a screen point (CSS px); fills this.hit. */
  pick(sx: number, sy: number, ignoreSel = false): PickHit {
    const { ctx } = this;
    const h = this.hit;
    h.ok = false;
    h.obj = null;
    h.start = false;
    const el = ctx.engine.renderer.domElement;
    const r = el.getBoundingClientRect();
    _ndc.set(((sx - r.left) / Math.max(1, r.width)) * 2 - 1, -((sy - r.top) / Math.max(1, r.height)) * 2 + 1);
    const cam = ctx.engine.camera;
    cam.updateMatrixWorld();
    _ray.setFromCamera(_ndc, cam);
    const ro = _ray.ray.origin;
    const rd = _ray.ray.direction;
    let best = ED.pickRange;
    // placed objects first (frozen bodies are not in the physics queries)
    for (const p of this.placed) {
      if (ignoreSel && this.sel.includes(p)) continue;
      const t = PlacedOps.hit(p, ro, rd);
      if (t >= 0 && t < best) {
        best = t;
        h.obj = p;
      }
    }
    // the start marker
    const st = this.lay?.start;
    if (st) {
      const a = this.anchor();
      const tmp = this.startBox(a);
      const t = PlacedOps.hit(tmp, ro, rd);
      if (t >= 0 && t < best) {
        best = t;
        h.obj = null;
        h.start = true;
      }
    }
    // the world: physics (buildings, roads, terrain colliders, ramps), then the terrain function
    try {
      const w = ctx.physics.raycast(ro, rd, best, groups(G.ALL, G.WORLD));
      if (w && w.toi < best) {
        best = w.toi;
        h.obj = null;
        h.start = false;
      }
    } catch {
      /* physics */
    }
    if (best >= ED.pickRange - 1 && rd.y < 0.05) {
      const t = this.marchGround(ro, rd, ED.pickRange);
      if (t >= 0) best = t;
    }
    if (best < ED.pickRange - 1) {
      h.p.copy(ro).addScaledVector(rd, best);
      h.dist = best;
      h.ok = true;
    }
    return h;
  }

  private marchGround(ro: THREE.Vector3, rd: THREE.Vector3, max: number): number {
    let t = 0.5;
    let step = 1;
    let prev = 0;
    for (let i = 0; i < 240 && t < max; i++) {
      const x = ro.x + rd.x * t;
      const y = ro.y + rd.y * t;
      const z = ro.z + rd.z * t;
      if (y <= this.cam.ground(x, z)) {
        // refine between prev and t
        let lo = prev;
        let hi = t;
        for (let k = 0; k < 10; k++) {
          const m = (lo + hi) / 2;
          if (ro.y + rd.y * m <= this.cam.ground(ro.x + rd.x * m, ro.z + rd.z * m)) hi = m;
          else lo = m;
        }
        return hi;
      }
      prev = t;
      t += step;
      step *= 1.05;
    }
    return -1;
  }

  private startBox(a: THREE.Vector3): Placed {
    const s = this.lay!.start!;
    const tmp = this.startTmp;
    tmp.bx = a.x + s.p[0];
    tmp.by = a.y + s.p[1] + 0.8;
    tmp.bz = a.z + s.p[2];
    tmp.hx = 1.1;
    tmp.hy = 0.8;
    tmp.hz = 2.3;
    tmp.byaw = s.yaw * DEG;
    return tmp;
  }

  private readonly startTmp: Placed = makePlaced({ id: -1, t: START_ID, p: [0, 0, 0], r: [0, 0, 0], s: 1 });

  private defaultYawDeg(): number {
    return round1(this.cam.yaw / DEG);
  }

  // ───────────────────────────── click: place / select ─────────────────────────────
  /** Click / tap / pad FIRE at a screen point. */
  click(sx: number, sy: number, add: boolean): void {
    if (this.st !== 'build') return;
    const h = this.pick(sx, sy);
    const armed = this.armedId;
    if (armed === START_ID) {
      if (!h.ok) return;
      this.setStartAt(h.p);
      return;
    }
    if (armed) {
      if (!h.ok) {
        this.toast('Point at the ground to place', 1000);
        return;
      }
      this.placeAt(armed, h.p, h.obj);
      return;
    }
    if (h.start) {
      this.selectStart();
      return;
    }
    if (h.obj) this.select(this.groupOf(h.obj), add);
    else if (!add) this.select([], false);
  }

  /** The object and, when grouped, its whole group. */
  private groupOf(p: Placed): Placed[] {
    const g = p.o.g;
    if (g === undefined) return [p];
    return this.placed.filter((x) => x.o.g === g);
  }

  /** Ctrl+G: the selection becomes one group (clicking any member selects all); again (or Ctrl+Shift+G) ungroups. */
  group(on?: boolean): string {
    if (this.st !== 'build') return 'error: grouping works in BUILD';
    if (this.sel.length < 1) return 'error: select what to group';
    const grouped = this.sel.every((p) => p.o.g !== undefined && p.o.g === this.sel[0].o.g);
    const make = on ?? !grouped;
    const before = this.sel.map((p) => cloneObj(p.o));
    let g = 0;
    if (make) {
      if (this.sel.length < 2) return 'error: select two or more to group (Shift+click / drag a box)';
      for (const p of this.placed) if (p.o.g !== undefined) g = Math.max(g, p.o.g);
      g++;
    }
    for (const p of this.sel) {
      if (make) p.o.g = g;
      else delete p.o.g;
    }
    this.hist.push({ kind: 'change', before, after: this.sel.map((p) => cloneObj(p.o)) });
    this.boxesDirty = true;
    return make ? `⛓ grouped ${this.sel.length}` : `⛓ ungrouped ${this.sel.length}`;
  }

  /** Place one `id` at a LOCAL point (snapped; on top of the object hit). */
  placeAt(id: string, at: THREE.Vector3, on: Placed | null, record = true): Placed | null {
    if (!this.lay) return null;
    const def = registry.spawnable(id);
    if (!def) {
      this.toast(`⚠ ${id} is not spawnable`);
      return null;
    }
    _w.copy(at);
    this.snapPoint(_w);
    if (on) _w.y = Math.max(_w.y, on.by + on.hy); // stack on what was hit
    else if (this.snapStep()) _w.y = this.surfaceAt(_w.x, _w.z, at.y + 1);
    const a = this.anchor();
    const lp = this.lastPose.get(id);
    const yawDeg = lp ? lp.yaw : this.defaultYawDeg();
    let pitch = lp?.pitch ?? 0;
    let roll = lp?.roll ?? 0;
    if (this.align && !on) {
      // the slope under it: pitch along its heading, roll across
      const y = yawDeg * DEG;
      const fx = Math.sin(y) * 0.8;
      const fz = Math.cos(y) * 0.8;
      const h = (dx: number, dz: number) => this.surfaceAt(_w.x + dx, _w.z + dz, _w.y + 2);
      pitch = round1(Math.atan2(h(fx, fz) - h(-fx, -fz), 1.6) / DEG);
      roll = round1(-Math.atan2(h(-fz, fx) - h(fz, -fx), 1.6) / DEG);
    }
    const o: LayoutObject = {
      id: 0,
      t: id,
      p: [round3(_w.x - a.x), round3(_w.y - a.y), round3(_w.z - a.z)],
      r: [yawDeg, pitch, roll],
      s: lp ? (Array.isArray(lp.s) ? [lp.s[0], lp.s[1], lp.s[2]] : lp.s) : 1,
    };
    const made = this.addObjects([o], record);
    if (made.length) this.ctx.events.emit('editor.placed', { id, count: 1 });
    return made[0] ?? null;
  }

  private setStartAt(p: THREE.Vector3): void {
    if (!this.lay) return;
    _w.copy(p);
    this.snapPoint(_w);
    const a = this.anchor();
    const before = this.lay.start ? { ...this.lay.start, p: [...this.lay.start.p] as Vec3 } : null;
    this.lay.start = {
      playable: this.lay.start?.playable ?? 'car',
      p: [round3(_w.x - a.x), round3(_w.y - a.y), round3(_w.z - a.z)],
      yaw: this.defaultYawDeg(),
      ...(this.lay.start?.speed ? { speed: this.lay.start.speed } : {}),
    };
    this.hist.push({ kind: 'start', before, after: this.lay.start });
    this.armedId = null;
    this.selectStart();
    this.toast(`🚩 PLAY starts here as ${this.lay.start.playable}`, 1300);
  }

  /** The start-as playable (palette chips / `editor start as <id>`). */
  startAs(id: string): string {
    if (!this.lay) return 'error: no layout';
    const def = registry.playable(id) ?? registry.playables().find((p) => p.id.endsWith('.' + id) || p.id.startsWith(id + '.') || p.name.toLowerCase() === id);
    if (!def && id !== 'car' && id !== 'foot') return `error: nothing called "${id}" to start as`;
    const pid = def?.id ?? id;
    const before = this.lay.start ? { ...this.lay.start, p: [...this.lay.start.p] as Vec3 } : null;
    if (this.lay.start) this.lay.start.playable = pid;
    else {
      // no marker yet: under the camera, facing its way
      const h = this.cameraHandoff({ position: new THREE.Vector3(), velocity: new THREE.Vector3(), yaw: 0, pitch: 0, agl: 0, grounded: true });
      const a = this.anchor();
      const y = this.surfaceAt(h.position.x, h.position.z, h.position.y);
      this.lay.start = { playable: pid, p: [round3(h.position.x - a.x), round3(y - a.y), round3(h.position.z - a.z)], yaw: this.defaultYawDeg() };
    }
    this.hist.push({ kind: 'start', before, after: this.lay.start });
    this.boxesDirty = true;
    this.palette?.sync();
    return `🚩 PLAY starts as ${pid}`;
  }

  arm(id: string | null): void {
    this.armedId = id;
    if (id && id !== START_ID) {
      const i = this.recent.indexOf(id);
      if (i >= 0) this.recent.splice(i, 1);
      this.recent.unshift(id);
      if (this.recent.length > 12) this.recent.length = 12;
    }
    if (id) {
      this.sel = [];
      this.startSel = false;
      this.syncGizmo();
    }
    this.cursorDirty = true;
    this.boxesDirty = true;
    this.palette?.sync();
  }

  // ───────────────────────────── per frame ─────────────────────────────
  update(_dt: number): void {
    const { ctx } = this;
    const real = Math.min(0.1, Math.max(0, ctx.engine.realDt));
    if (this.st === 'play') {
      this.stepPlay(_dt, real);
      if (this.respawnQ.length) this.stepRespawn(ED.respawnMs);
      return;
    }
    if (this.st !== 'build') return;
    if (ctx.game.mode !== 'editor') return;
    // fly
    const s = ctx.input.state;
    const en = ctx.input.enabled;
    let mx = en ? s.moveX : 0;
    let my = en ? s.moveY : 0;
    if (this.stickId >= 0) {
      mx += this.stickX;
      my += this.stickY;
    }
    const radialOpen = !!this.radial?.open;
    const padEdit = !radialOpen && this.padGizmo && (this.sel.length > 0 || this.startSel);
    if (padEdit) {
      this.padEdit(real, mx, my, en ? s.up - s.down : 0, en && s.boost);
      mx = my = 0;
    }
    // the radial palette owns both sticks while it is open (the camera holds still)
    if (!padEdit && !radialOpen) this.cam.fly(real, mx, my, en ? s.up : 0, en ? s.down : 0, en && s.boost);
    else this.cam.fly(real, 0, 0, 0, 0, false);
    if (en && !radialOpen && (s.lookX || s.lookY) && this.lastPadLook()) this.cam.look(s.lookX, s.lookY, ED.lookSens * 0.9);
    if (this.touchTool === 'pending') this.checkHold();
    if (this.anim) this.stepAnim(real);
    if (en) this.readActions();
    this.pollPad(en);
    // respawn + bounds
    if (this.respawnQ.length || this.parkCar) this.stepRespawn(ED.respawnMs);
    if (this.refineQ.length) this.stepRefine();
    // cursor (when the pointer or the camera moved)
    if (this.cam.pos.distanceToSquared(this.camPrev) > 1e-4) {
      this.camPrev.copy(this.cam.pos);
      this.cursorDirty = true;
    }
    if (this.cursorDirty) this.updateCursor();
    if (this.boxesDirty) this.rebuildBoxes();
    // the proxy follows a single selection that moved by itself (pending respawns)
    // F03: compose our override now (the director feature may be off)
    ctx.cameraRig.lateUpdate?.();
  }

  /** Pad look comes through input.state too; mouse look is ours (right drag), so input look is the pad / agent only. */
  private lastPadLook(): boolean {
    return !this.looking;
  }

  uiUpdate(realDt: number): void {
    this.overlay?.tick(realDt);
    this.lib.tick(realDt);
    this.statusT -= realDt;
    if (this.statusT <= 0 && this.palette && this.st !== 'off') {
      this.statusT = 0.25;
      this.palette.tickStatus();
    }
  }

  private stepPlay(dt: number, real: number): void {
    const { ctx } = this;
    this.playT += dt;
    // effects on their timers (game time: bullet time slows them too)
    if (this.effectsQ.length) {
      const a = this.anchor();
      for (let i = this.effectsQ.length - 1; i >= 0; i--) {
        const e = this.effectsQ[i];
        e.t -= dt;
        if (e.t > 0) continue;
        this.effectsQ.splice(i, 1);
        try {
          this.ops.fire(e.p, a);
        } catch (err) {
          reportError(`[editor] firing ${e.p.o.t} threw`, err);
        }
      }
    }
    // ghost trail of this run (ABSOLUTE samples)
    if (ED.ghostHz > 0 && ctx.game.state === 'driving') {
      this.ghostT -= real;
      if (this.ghostT <= 0 && this.ghostN < this.ghostAbs.length / 3) {
        this.ghostT = 1 / ED.ghostHz;
        const h = ctx.control.handoff(this.tmpH);
        const off = ctx.origin.offset;
        const i = this.ghostN * 3;
        const px = h.position.x + off.x;
        const py = h.position.y;
        const pz = h.position.z + off.z;
        // skip standing still
        if (this.ghostN === 0 || (px - this.ghostAbs[i - 3]) ** 2 + (pz - this.ghostAbs[i - 1]) ** 2 > 0.25) {
          this.ghostAbs[i] = px;
          this.ghostAbs[i + 1] = py;
          this.ghostAbs[i + 2] = pz;
          this.ghostN++;
        }
      }
    }
  }

  private readActions(): void {
    const inp = this.ctx.input;
    if (this.radial?.open) {
      // B closes the radial untouched (the D-pad release then does nothing)
      if (inp.pressed('editor.cancel')) {
        this.radial.close();
        this.ddCancel = true;
      }
      return;
    }
    if (inp.pressed('editor.move')) this.setGizmo('move');
    if (inp.pressed('editor.rotate')) this.setGizmo('rotate');
    if (inp.pressed('editor.scale')) this.setGizmo('scale');
    if (inp.pressed('editor.snap')) this.snapCycle();
    if (inp.pressed('editor.rotL')) this.turn(this.snapStep() ? -ED.rotSnapDeg : -5);
    if (inp.pressed('editor.rotR')) this.turn(this.snapStep() ? ED.rotSnapDeg : 5);
    if (inp.pressed('editor.delete')) this.toast(this.removeSelected(), 1000);
    if (inp.pressed('editor.dup')) this.toast(this.duplicate(), 900);
    if (inp.pressed('editor.palette')) this.palette?.focusSearch();
    if (inp.pressed('editor.cancel')) this.cancelTool();
    if (inp.pressed('editor.play')) this.toast(this.play());
    // pad D-pad ↑: tap = undo, hold = redo (fires on the release, reading the hold first)
    const held = inp.heldFor('editor.undo');
    if (inp.released('editor.undo')) this.toast(held >= 0.45 ? this.redo() : this.undo(), 900);
    inp.pressed('editor.undo');
  }

  /** Esc / pad B: drop the armed item, else the selection, else the pad gizmo. True when something was dropped. */
  cancelTool(): boolean {
    if (this.padGizmo) {
      this.commitPadEdit();
      this.padGizmo = false;
      this.toast('✋ Fly', 700);
      return true;
    }
    if (this.armedId) {
      this.arm(null);
      return true;
    }
    if (this.sel.length || this.startSel) {
      this.select([], false);
      this.startSel = false;
      this.syncGizmo();
      return true;
    }
    return false;
  }

  private stepRefine(): void {
    const a = this.anchor();
    for (let i = this.refineQ.length - 1; i >= 0; i--) {
      const p = this.refineQ[i];
      if (--p.refine > 0) continue;
      this.refineQ.splice(i, 1);
      if (!this.byId.has(p.o.id)) continue;
      this.ops.measure(p, a);
      this.boxesDirty = true;
    }
  }

  private updateCursor(): void {
    this.cursorDirty = false;
    const ov = this.overlay;
    if (!ov) return;
    const el = this.ctx.engine.renderer.domElement;
    const r = el.getBoundingClientRect();
    const usePad = this.padMode || this.mx < 0;
    const sx = usePad ? r.left + r.width / 2 : this.mx;
    const sy = usePad ? r.top + r.height / 2 : this.my;
    this.palette?.showCross(this.padMode);
    const h = this.pick(sx, sy, this.dragging);
    if (!h.ok) {
      ov.cursor(0, 0, 0, 0, 0, 0, 0, -1);
      ov.grid.visible = false;
      return;
    }
    _w.copy(h.p);
    const armed = this.armedId;
    if (armed) this.snapPoint(_w);
    if (armed && h.obj) _w.y = Math.max(_w.y, h.obj.by + h.obj.hy);
    const a = this.anchor();
    ov.grid.visible = true;
    ov.placeGrid(_w.x, armed && h.obj ? _w.y : h.p.y, _w.z, this.snapStep() || 1, a.x, a.z, this.snapStep() > 0);
    if (armed === START_ID) {
      ov.cursor(_w.x, _w.y + 0.8, _w.z, 1.1, 0.8, 2.3, this.cam.yaw, BOX.start);
      return;
    }
    if (armed) {
      const def = registry.spawnable(armed) ?? null;
      defaultHalf(def, _v);
      const lp = this.lastPose.get(armed);
      const s = lp ? uniformScale(lp.s) : 1;
      const yaw = (lp ? lp.yaw : this.defaultYawDeg()) * DEG;
      const full = (this.lay?.objects.length ?? 0) >= this.cap();
      ov.cursor(_w.x, _w.y + _v.y * s, _w.z, _v.x * s, _v.y * s, _v.z * s, yaw, full ? BOX.cursorBad : BOX.cursor);
      return;
    }
    // hover highlight
    if (h.obj && !this.sel.includes(h.obj)) {
      const p = h.obj;
      ov.cursor(p.bx, p.by, p.bz, p.hx, p.hy, p.hz, p.byaw, BOX.cursor);
    } else ov.cursor(0, 0, 0, 0, 0, 0, 0, -1);
  }

  private rebuildBoxes(): void {
    this.boxesDirty = false;
    const ov = this.overlay;
    if (!ov) return;
    ov.begin();
    for (const p of this.placed) {
      const kind = this.sel.includes(p) ? BOX.selected : !p.def ? BOX.missing : p.effect ? BOX.effect : BOX.placed;
      ov.add(p.bx, p.by, p.bz, p.hx, p.hy, p.hz, p.byaw, kind);
    }
    const s = this.lay?.start;
    if (s) {
      const a = this.anchor();
      const b = this.startBox(a);
      ov.add(b.bx, b.by, b.bz, b.hx, b.hy, b.hz, b.byaw, this.startSel ? BOX.selected : BOX.start);
      // the arrow: a long thin box ahead of the start
      const yaw = s.yaw * DEG;
      ov.add(b.bx + Math.sin(yaw) * 4.2, b.by - 0.6, b.bz + Math.cos(yaw) * 4.2, 0.12, 0.05, 1.8, yaw, BOX.start, 0);
    }
    ov.end();
    ov.boxes.visible = this.st === 'build';
  }

  // ───────────────────────────── scripted edits (video maker) ─────────────────────────────
  /** `editor scale S | move DX DY DZ | turn D [over T]`: the selection, live (over T s = it glides / grows on camera). */
  editSelection(kind: 'scale' | 'move' | 'turn', v: number[], over: number): string {
    if (this.st !== 'build') return `error: editor ${kind} works in BUILD`;
    if (!this.sel.length) return 'error: select something first (editor select all | <id>…)';
    this.finishAnim();
    const list = this.sel.slice();
    const T = Number.isFinite(over) && over > 0 ? Math.min(60, over) : 0;
    const dp: Vec3 = kind === 'move' ? [v[0] || 0, v[1] || 0, v[2] || 0] : [0, 0, 0];
    const dyaw = kind === 'turn' ? v[0] || 0 : 0;
    const s1 = kind === 'scale' ? clampScale(v[0], ED.scaleMin, ED.scaleMax) : null;
    this.anim = { list, before: list.map((p) => cloneObj(p.o)), t: 0, T, dp, dyaw, s1 };
    if (!T) this.finishAnim();
    const n = `${list.length} object${list.length === 1 ? '' : 's'}`;
    const what = kind === 'scale' ? `⤢ ${n} to ×${s1}` : kind === 'move' ? `↔ ${n} by ${dp.join(' ')} m` : `⟳ ${n} by ${dyaw}°`;
    return `${what}${T ? ` over ${T} s (live)` : ''}`;
  }

  private stepAnim(real: number): void {
    const an = this.anim;
    if (!an) return;
    an.t += real;
    const k = an.T > 0 ? Math.min(1, an.t / an.T) : 1;
    if (k >= 1) this.finishAnim();
    else this.applyAnim(k);
  }

  private applyAnim(k: number): void {
    const an = this.anim;
    if (!an) return;
    const e = k * k * (3 - 2 * k);
    const a = this.anchor();
    for (let i = 0; i < an.list.length; i++) {
      const p = an.list[i];
      const b = an.before[i];
      if (!this.byId.has(p.o.id)) continue;
      const o = p.o;
      o.p[0] = round3(b.p[0] + an.dp[0] * e);
      o.p[1] = round3(b.p[1] + an.dp[1] * e);
      o.p[2] = round3(b.p[2] + an.dp[2] * e);
      o.r[0] = round1(b.r[0] + an.dyaw * e);
      if (an.s1 !== null) {
        const s0 = uniformScale(b.s);
        o.s = round2(s0 + (an.s1 - s0) * e);
      }
      this.ops.live(p, a, true);
      this.ops.fitBounds(p, a);
    }
    this.boxesDirty = true;
    if (this.sel.length) this.syncGizmo();
  }

  /** Land a scripted edit: final pose, respawn what can't take it live, one undo step. */
  private finishAnim(): void {
    const an = this.anim;
    if (!an) return;
    this.applyAnim(1);
    this.anim = null;
    const a = this.anchor();
    const before: LayoutObject[] = [];
    const after: LayoutObject[] = [];
    for (let i = 0; i < an.list.length; i++) {
      const p = an.list[i];
      if (!this.byId.has(p.o.id)) continue;
      this.respawnOne(p, a);
      before.push(an.before[i]);
      after.push(cloneObj(p.o));
    }
    if (after.length) this.hist.push({ kind: 'change', before, after });
    this.syncGizmo();
    this.boxesDirty = true;
  }

  // ───────────────────────────── pad ─────────────────────────────
  private pollPad(enabled: boolean): void {
    const pads = typeof navigator !== 'undefined' && navigator.getGamepads ? navigator.getGamepads() : null;
    let gp: Gamepad | null = null;
    if (pads) for (const p of pads) if (p && p.connected && p.mapping === 'standard') { gp = p; break; }
    if (!gp) return;
    const b = gp.buttons;
    const edge = (i: number) => {
      const now = !!b[i]?.pressed;
      const was = this.padPrev[i] ?? true; // held when BUILD started = not a press
      this.padPrev[i] = now;
      return now && !was;
    };
    const rb = edge(PAD_RB);
    const lb = edge(PAD_LB);
    const dd = edge(PAD_DDOWN);
    let any = false;
    for (let i = 0; i < b.length; i++) if (b[i]?.pressed) any = true;
    for (const ax of gp.axes) if (Math.abs(ax) > 0.35) any = true;
    if (any && !this.padMode) {
      this.padMode = true;
      this.cursorDirty = true;
    }
    if (!enabled || (gp.buttons[8]?.pressed ?? false)) {
      // View held = chords (map, codex…); blocked input closes the radial untouched
      if (this.radial?.open) this.radial.close();
      this.ddT = -1;
      return;
    }
    // D-pad ↓: tap = the next item, hold = the radial palette (stick points, LB / RB pages, release picks)
    if (dd) {
      this.ddT = performance.now();
      this.ddCancel = false;
    }
    if (this.ddT >= 0) {
      if (b[PAD_DDOWN]?.pressed) {
        const ax = gp.axes;
        const lx = ax[0] ?? 0;
        const ly = ax[1] ?? 0;
        const rx = ax[2] ?? 0;
        const ry = ax[3] ?? 0;
        const l2 = lx * lx + ly * ly;
        const r2 = rx * rx + ry * ry;
        if (!this.radial?.open && !this.ddCancel && performance.now() - this.ddT >= ED.radialHoldMs) {
          this.openRadial();
          this.radLockL = l2 > 0.12;
          this.radLockR = r2 > 0.12;
        }
        if (this.radial?.open) {
          if (this.radLockL && l2 < 0.09) this.radLockL = false;
          if (this.radLockR && r2 < 0.09) this.radLockR = false;
          // the stronger free stick points (either one works)
          if (!this.radLockL && (this.radLockR || l2 >= r2)) this.radial.point(lx, ly);
          else if (!this.radLockR) this.radial.point(rx, ry);
          if (lb) this.radial.turn(-1);
          if (rb) this.radial.turn(1);
          return;
        }
      } else {
        const wasOpen = !!this.radial?.open;
        this.ddT = -1;
        if (wasOpen) this.pickRadial();
        else if (!this.ddCancel) this.armNext();
        this.ddCancel = false;
      }
    }
    const el = this.ctx.engine.renderer.domElement.getBoundingClientRect();
    if (rb) this.click(el.left + el.width / 2, el.top + el.height / 2, false);
    if (lb) {
      // ALT: fly → move → rotate → scale → fly (the left stick drags the selection along the gizmo)
      if (!this.padGizmo) {
        this.padGizmo = true;
        this.setGizmo('move');
      } else if (this.gm === 'move') this.setGizmo('rotate');
      else if (this.gm === 'rotate') this.setGizmo('scale');
      else {
        this.commitPadEdit();
        this.padGizmo = false;
        this.setGizmo('move');
      }
      this.toast(this.padGizmo ? `🎮 ${this.gm === 'move' ? '↔ Move' : this.gm === 'rotate' ? '⟳ Rotate' : '⤢ Scale'} with the left stick (LB next, B fly)` : '✋ Fly', 1200);
    }
  }

  // ───────────────────────────── pad radial palette ─────────────────────────────
  private openRadial(): void {
    if (!this.radial || this.st !== 'build') return;
    this.radial.show(this.radialPages(), this.radialPage, this.armedId);
    this.ctx.events.emit('vibrate', { pattern: 10 });
  }

  private pickRadial(): void {
    const r = this.radial;
    if (!r) return;
    this.radialPage = r.pageIndex;
    const it = r.close();
    if (!it) return;
    if (it.id === '') {
      this.arm(null);
      this.toast('✋ Select', 700);
      return;
    }
    this.arm(it.id);
    this.toast(`${it.icon} ${it.name}`, 900);
  }

  /** Page 1 = select / start / recently used (+ favourites until there are enough); then every group, 8 a page. */
  private radialPages(): RadialPage[] {
    const first: RadialItem[] = [
      { id: '', icon: '✋', name: 'Select' },
      { id: START_ID, icon: '🚩', name: 'Start here' },
    ];
    const seen = new Set<string>();
    const push = (id: string) => {
      if (first.length >= 8 || seen.has(id)) return;
      const d = registry.spawnable(id);
      if (!d) return;
      seen.add(id);
      first.push({ id: d.id, icon: d.icon, name: shortName(d.name) });
    };
    for (const id of this.recent) push(id);
    for (const id of RADIAL_DEFAULTS) push(id);
    const pages: RadialPage[] = [{ title: this.recent.length ? 'Recent' : 'Favourites', items: first }];
    const groups = new Map<string, SpawnableDef[]>();
    for (const d of registry.spawnables()) {
      let g = groups.get(d.group);
      if (!g) groups.set(d.group, (g = []));
      g.push(d);
    }
    for (const name of [...groups.keys()].sort()) {
      const list = groups.get(name)!.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      const n = Math.ceil(list.length / 8);
      for (let i = 0; i < n; i++) {
        pages.push({
          title: n > 1 ? `${name} ${i + 1}/${n}` : name,
          items: list.slice(i * 8, i * 8 + 8).map((d) => ({ id: d.id, icon: d.icon, name: shortName(d.name) })),
        });
      }
    }
    return pages;
  }

  // ───────────────────────────── phone hold gestures ─────────────────────────────
  /** A still finger for touchHoldMs: box select (nothing armed) or paint a row (an item armed). */
  private checkHold(): void {
    if (this.touches.size !== 1 || this.moved || (this.tc?.dragging ?? false) || this.tcDragged) {
      this.touchTool = 'none';
      this.holdShow('off');
      return;
    }
    if (performance.now() - this.downT < ED.touchHoldMs) return;
    const armed = this.armedId;
    if (armed === START_ID) {
      this.touchTool = 'none';
      this.holdShow('off');
      return;
    }
    this.touchTool = armed ? 'paint' : 'box';
    this.holdShow('go', this.downX, this.downY);
    this.ctx.events.emit('vibrate', { pattern: 14 });
    if (this.holdHints < 2) {
      this.holdHints++;
      this.toast(armed ? '✍ Drag: a row of them' : '▭ Drag: box select', 1100);
    }
  }

  /** The ring under the finger: 'on' = closing in (holding), 'go' = the gold pop (the tool is live). */
  private holdShow(mode: 'off' | 'on' | 'go', x = 0, y = 0): void {
    let h = this.holdEl;
    if (!h && mode !== 'off' && this.palette) {
      h = document.createElement('div');
      h.className = 'ed-hold';
      this.palette.root.append(h);
      this.holdEl = h;
    }
    if (!h) return;
    h.classList.remove('on', 'go');
    if (mode === 'off' || !this.palette) return;
    const r = this.palette.root.getBoundingClientRect();
    h.style.left = `${x - r.left}px`;
    h.style.top = `${y - r.top}px`;
    h.style.setProperty('--hold', `${ED.touchHoldMs}ms`);
    void h.offsetWidth; // restart the animation
    h.classList.add(mode);
  }

  /** Commit a painted row (one undo step). */
  private finishPaint(): void {
    if (!this.painting) return;
    this.painting = false;
    if (this.paintMade.length) {
      this.hist.push({ kind: 'add', objs: this.paintMade });
      this.toast(`placed ${this.paintMade.length} in a row`, 900);
    }
    this.paintMade = [];
  }

  /** End a box drag: select what is inside (unless cancelled). */
  private finishBox(x: number, y: number, add: boolean, cancel: boolean): void {
    if (!this.boxing) return;
    this.boxing = false;
    if (this.boxEl) this.boxEl.style.display = 'none';
    if (!cancel && this.st === 'build') this.boxSelect(this.downX, this.downY, x, y, add);
  }

  /** Leaving BUILD / a second finger: no half-done gesture survives. */
  private dropGestures(): void {
    this.touchTool = 'none';
    this.holdShow('off');
    this.finishBox(0, 0, false, true);
    this.finishPaint();
    this.touches.clear();
    this.stickId = -1;
    this.stickX = this.stickY = 0;
    if (this.knobEl) this.knobEl.style.transform = '';
    if (this.radial?.open) this.radial.close();
    this.ddT = -1;
  }

  /** Pad D-pad ↓: the next item of the palette list (cycles the category shown). */
  private armNext(): void {
    const all = registry.spawnables();
    if (!all.length) return;
    const i = this.armedId ? all.findIndex((s) => s.id === this.armedId) : -1;
    const next = all[(i + 1) % all.length];
    this.arm(next.id);
    this.toast(`${next.icon} ${next.name}`, 900);
  }

  /** Pad gizmo: the left stick drags the selection (move: camera-relative, triggers up / down; rotate: yaw; scale). */
  private padEdit(dt: number, mx: number, my: number, ud: number, boost: boolean): void {
    if (Math.abs(mx) < 0.15 && Math.abs(my) < 0.15 && Math.abs(ud) < 0.15) {
      if (this.padEditBefore) {
        this.padEditT += dt;
        if (this.padEditT > 0.35) this.commitPadEdit();
      }
      return;
    }
    this.padEditT = 0;
    const a = this.anchor();
    if (this.startSel && this.lay?.start) {
      const s = this.lay.start;
      const v = (boost ? 16 : 5) * dt;
      const f = this.cam.yaw;
      s.p = [round3(s.p[0] + (Math.sin(f) * my - Math.cos(f) * mx) * v), s.p[1], round3(s.p[2] + (Math.cos(f) * my + Math.sin(f) * mx) * v)];
      if (this.gm === 'rotate') s.yaw = round1(s.yaw - mx * 90 * dt);
      this.boxesDirty = true;
      this.syncGizmo();
      return;
    }
    if (!this.padEditBefore) this.padEditBefore = this.sel.map((p) => cloneObj(p.o));
    for (const p of this.sel) {
      const o = p.o;
      if (this.gm === 'move') {
        const v = (boost ? 16 : 5) * dt;
        const f = this.cam.yaw;
        o.p = [round3(o.p[0] + (Math.sin(f) * my - Math.cos(f) * mx) * v), round3(o.p[1] + ud * v), round3(o.p[2] + (Math.cos(f) * my + Math.sin(f) * mx) * v)];
      } else if (this.gm === 'rotate') {
        o.r = [round1(o.r[0] - mx * 90 * dt), o.r[1], o.r[2]];
      } else {
        const k = Math.exp(my * dt * 0.8);
        o.s = round2(clampScale(uniformScale(o.s) * k, ED.scaleMin, ED.scaleMax));
      }
      this.ops.live(p, a, true);
      this.ops.fitBounds(p, a);
    }
    this.boxesDirty = true;
    this.syncGizmo();
  }

  private commitPadEdit(): void {
    const before = this.padEditBefore;
    this.padEditBefore = null;
    this.padEditT = 0;
    if (!before) return;
    const after = this.sel.map((p) => cloneObj(p.o));
    this.hist.push({ kind: 'change', before, after });
    const a = this.anchor();
    for (const p of this.sel) this.respawnOne(p, a);
    this.boxesDirty = true;
  }

  // ───────────────────────────── pointer / keys ─────────────────────────────
  private listen(on: boolean): void {
    for (const off of this.offsInput) off();
    this.offsInput.length = 0;
    if (!on) return;
    const el = this.ctx.engine.renderer.domElement;
    const add = <K extends keyof HTMLElementEventMap>(t: K, fn: (e: HTMLElementEventMap[K]) => void, opts: AddEventListenerOptions) => {
      el.addEventListener(t, fn as EventListener, opts);
      this.offsInput.push(() => el.removeEventListener(t, fn as EventListener, opts));
    };
    add('pointerdown', (e) => this.onDown(e), { capture: true });
    add('pointermove', (e) => this.onMove(e), { capture: true });
    add('pointerup', (e) => this.onUp(e), { capture: true });
    add('pointercancel', (e) => this.onUp(e, true), { capture: true });
    add('wheel', (e) => this.onWheel(e), { capture: true, passive: false });
    add('contextmenu', (e) => e.preventDefault(), { capture: true });
    const leave = () => {
      this.mx = this.my = -1;
      this.cursorDirty = true;
    };
    el.addEventListener('pointerleave', leave);
    this.offsInput.push(() => el.removeEventListener('pointerleave', leave));
  }

  private readonly offsInput: (() => void)[] = [];

  private foreign(): boolean {
    const f = this.ctx.features as { god?: { isOpen?: boolean } };
    return !!f.god?.isOpen || !this.ctx.input.enabled || this.ctx.game.state !== 'driving';
  }

  private onDown(e: PointerEvent): void {
    if (this.st !== 'build' || this.foreign()) return;
    this.padMode = false;
    this.tcDragged = this.tc?.dragging ?? false;
    if (e.pointerType === 'touch') {
      this.touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (this.touches.size === 2) {
        this.startPinch();
        // a second finger: pinch / pan wins over a half-done box / row
        if (this.touchTool !== 'none') {
          const tool = this.touchTool;
          this.touchTool = 'none';
          this.holdShow('off');
          if (tool === 'box') this.finishBox(0, 0, false, true);
          else this.finishPaint();
        }
      }
      this.downX = e.clientX;
      this.downY = e.clientY;
      this.downT = performance.now();
      this.moved = false;
      this.lastX = e.clientX;
      this.lastY = e.clientY;
      if (this.touches.size === 1) {
        this.touchTool = 'pending';
        this.holdShow('on', e.clientX, e.clientY);
      }
      return;
    }
    this.downBtn = e.button;
    this.downX = this.lastX = e.clientX;
    this.downY = this.lastY = e.clientY;
    this.moved = false;
    if (e.button === 2) {
      this.looking = true;
      try {
        (e.target as Element).setPointerCapture?.(e.pointerId);
      } catch {
        /* capture */
      }
    } else if (e.button === 1) {
      this.panning = true;
      e.preventDefault();
    }
  }

  private onMove(e: PointerEvent): void {
    if (this.st !== 'build') return;
    if (e.pointerType === 'touch') {
      const t = this.touches.get(e.pointerId);
      if (!t) return;
      t.x = e.clientX;
      t.y = e.clientY;
      if (this.tc?.dragging) return;
      if (this.touches.size >= 2) {
        this.movePinch();
        this.moved = true;
        return;
      }
      if (this.touchTool === 'box' || this.touchTool === 'paint') {
        // held, then dragged: the box / the row follows the finger (no looking)
        if (!this.moved && (e.clientX - this.downX) ** 2 + (e.clientY - this.downY) ** 2 > 64) this.moved = true;
        this.lastX = e.clientX;
        this.lastY = e.clientY;
        if (!this.moved || this.foreign()) return;
        if (this.touchTool === 'box') this.boxStep(e.clientX, e.clientY);
        else this.paintStep(e.clientX, e.clientY);
        return;
      }
      const dx = e.clientX - this.lastX;
      const dy = e.clientY - this.lastY;
      this.lastX = e.clientX;
      this.lastY = e.clientY;
      if (!this.moved && (e.clientX - this.downX) ** 2 + (e.clientY - this.downY) ** 2 > 64) this.moved = true;
      if (this.moved) this.cam.look(dx * 1.3, dy * 1.3);
      return;
    }
    this.mx = e.clientX;
    this.my = e.clientY;
    this.cursorDirty = true;
    const dx = e.clientX - this.lastX;
    const dy = e.clientY - this.lastY;
    this.lastX = e.clientX;
    this.lastY = e.clientY;
    if ((e.clientX - this.downX) ** 2 + (e.clientY - this.downY) ** 2 > 36) this.moved = true;
    if (this.downBtn === 0 && this.moved && !this.tcDragged && !(this.tc?.dragging ?? false) && !this.foreign()) {
      if (this.armedId && this.armedId !== START_ID) this.paintStep(e.clientX, e.clientY);
      else if (!this.armedId) this.boxStep(e.clientX, e.clientY);
      return;
    }
    if (this.looking) this.cam.look(dx, dy);
    else if (this.panning) {
      const d = this.hit.ok ? this.hit.dist : 30;
      const k = this.cam.metersPerPixel(d);
      this.cam.pan(-dx * k, dy * k);
    }
  }

  private onUp(e: PointerEvent, cancel = false): void {
    if (e.pointerType === 'touch') {
      const had = this.touches.delete(e.pointerId);
      if (!had || this.st !== 'build') return;
      if (this.touches.size === 1) {
        const [t] = this.touches.values();
        this.lastX = t.x;
        this.lastY = t.y;
      }
      const tool = this.touchTool;
      if (this.touches.size === 0) {
        this.touchTool = 'none';
        this.holdShow('off');
      }
      if (this.touches.size === 0 && (tool === 'box' || tool === 'paint')) {
        const still = !this.moved;
        if (tool === 'box') this.finishBox(e.clientX, e.clientY, false, cancel || still);
        else this.finishPaint();
        // held without dragging = a plain tap (select / place one)
        if (still && !cancel && !this.foreign()) this.click(e.clientX, e.clientY, false);
        this.tcDragged = false;
        return;
      }
      const tap = !cancel && !this.moved && this.touches.size === 0 && performance.now() - this.downT < 600 && !this.tcDragged && !(this.tc?.dragging ?? false);
      if (tap && !this.foreign()) this.click(e.clientX, e.clientY, false);
      if (this.touches.size === 0) this.tcDragged = false;
      return;
    }
    const btn = this.downBtn;
    this.downBtn = -1;
    if (btn === 2) this.looking = false;
    if (btn === 1) this.panning = false;
    this.finishPaint();
    if (this.boxing) {
      this.finishBox(e.clientX, e.clientY, e.shiftKey || e.ctrlKey, cancel);
      this.tcDragged = false;
      return;
    }
    if (this.st !== 'build' || cancel) return;
    if (btn === 0 && !this.moved && !this.tcDragged && !this.foreign()) this.click(e.clientX, e.clientY, e.shiftKey || e.ctrlKey);
    this.tcDragged = false;
  }

  /** LMB drag with an item armed: one every `spacing` m along the drag (one undo step for the row). */
  private paintStep(x: number, y: number): void {
    const id = this.armedId;
    if (!id) return;
    const h = this.pick(x, y, true);
    if (!h.ok) return;
    const def = registry.spawnable(id);
    const sp = Math.max(this.snapStep() || 0, (def?.footprint ?? 1.5) * 2.1, 0.8);
    if (!this.painting) {
      // the first one where the drag started
      this.painting = true;
      this.paintMade = [];
      const h0 = this.pick(this.downX, this.downY, true);
      const p0 = this.placeAt(id, h0.ok ? h0.p : h.p, h0.ok ? h0.obj : h.obj, false);
      if (p0) {
        this.paintMade.push(p0.o);
        this.paintLast.set(p0.bx, p0.by, p0.bz);
      } else this.paintLast.copy(h.p);
    }
    const dx = h.p.x - this.paintLast.x;
    const dz = h.p.z - this.paintLast.z;
    const d = Math.sqrt(dx * dx + dz * dz);
    if (d < sp) return;
    // lay them at exact steps along the drag, facing along it
    const n = Math.min(20, Math.floor(d / sp));
    const yawDeg = round1(Math.atan2(dx, dz) / DEG);
    const lp = this.lastPose.get(id);
    this.lastPose.set(id, { yaw: yawDeg, pitch: lp?.pitch ?? 0, roll: lp?.roll ?? 0, s: lp?.s ?? 1 });
    for (let i = 1; i <= n; i++) {
      _w.set(this.paintLast.x + (dx / d) * sp, h.p.y, this.paintLast.z + (dz / d) * sp);
      _w.y = this.surfaceAt(_w.x, _w.z, h.p.y + 2);
      const p = this.placeAt(id, _w, null, false);
      this.paintLast.copy(_w);
      if (!p) break;
      this.paintMade.push(p.o);
    }
  }

  /** LMB drag on empty space: the rectangle (DOM). */
  private boxStep(x: number, y: number): void {
    this.boxing = true;
    let el = this.boxEl;
    if (!el && this.palette) {
      el = document.createElement('div');
      el.className = 'ed-box';
      this.palette.root.append(el);
      this.boxEl = el;
    }
    if (!el) return;
    const r = this.palette!.root.getBoundingClientRect();
    el.style.display = 'block';
    el.style.left = `${Math.min(x, this.downX) - r.left}px`;
    el.style.top = `${Math.min(y, this.downY) - r.top}px`;
    el.style.width = `${Math.abs(x - this.downX)}px`;
    el.style.height = `${Math.abs(y - this.downY)}px`;
  }

  /** Select every placed object whose centre is inside the screen rectangle (Shift adds). */
  private boxSelect(x0: number, y0: number, x1: number, y1: number, add: boolean): void {
    const cam = this.ctx.engine.camera;
    const r = this.ctx.engine.renderer.domElement.getBoundingClientRect();
    const lx = Math.min(x0, x1);
    const hx = Math.max(x0, x1);
    const ly = Math.min(y0, y1);
    const hy = Math.max(y0, y1);
    cam.updateMatrixWorld();
    const hits: Placed[] = [];
    for (const p of this.placed) {
      _v.set(p.bx, p.by, p.bz).project(cam);
      if (_v.z > 1 || _v.z < -1) continue;
      const sx = r.left + ((_v.x + 1) / 2) * r.width;
      const sy = r.top + ((1 - _v.y) / 2) * r.height;
      if (sx >= lx && sx <= hx && sy >= ly && sy <= hy) hits.push(p);
    }
    if (!add) this.sel = [];
    for (const p of hits) if (!this.sel.includes(p)) this.sel.push(p);
    this.startSel = false;
    this.syncGizmo();
    this.boxesDirty = true;
    this.toast(`${this.sel.length} selected`, 800);
  }

  private onWheel(e: WheelEvent): void {
    if (this.st !== 'build' || this.foreign()) return;
    e.preventDefault();
    const up = e.deltaY < 0;
    if (e.altKey && this.sel.length) {
      this.turn(up ? ED.rotSnapDeg : -ED.rotSnapDeg);
      return;
    }
    this.cam.speed = Math.max(ED.flyMin, Math.min(ED.flyMax, this.cam.speed * (up ? 1.2 : 1 / 1.2)));
    this.toast(`🛸 Fly speed ${Math.round(this.cam.speed)} m/s`, 700);
  }

  private startPinch(): void {
    const [a, b] = [...this.touches.values()];
    this.pinch.d = len2(a.x - b.x, a.y - b.y);
    this.pinch.x = (a.x + b.x) / 2;
    this.pinch.y = (a.y + b.y) / 2;
  }

  private movePinch(): void {
    const [a, b] = [...this.touches.values()];
    if (!a || !b) return;
    const d = len2(a.x - b.x, a.y - b.y);
    const x = (a.x + b.x) / 2;
    const y = (a.y + b.y) / 2;
    const dist = this.hit.ok ? this.hit.dist : 30;
    const k = this.cam.metersPerPixel(dist);
    this.cam.dolly((d - this.pinch.d) * k * 2.5);
    this.cam.pan(-(x - this.pinch.x) * k, (y - this.pinch.y) * k);
    this.pinch.d = d;
    this.pinch.x = x;
    this.pinch.y = y;
  }

  /** Window keys while a session is active: Ctrl chords, Enter, `, Esc (the rest are registered actions). */
  private onKey(e: KeyboardEvent): void {
    if (this.st === 'off' || e.repeat) return;
    const t = e.target as HTMLElement | null;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
    const f = this.ctx.features as { god?: { isOpen?: boolean } };
    if (f.god?.isOpen || this.ctx.game.state !== 'driving') return;
    if (e.code === 'Backquote') {
      e.preventDefault();
      e.stopPropagation(); // ?debug's panel stays shut while a layout session owns the key
      this.toast(this.toggle());
      return;
    }
    if (this.st !== 'build' || !this.ctx.input.enabled) return;
    const ctrl = e.ctrlKey || e.metaKey;
    if (ctrl && e.code === 'KeyZ') {
      e.preventDefault();
      this.toast(e.shiftKey ? this.redo() : this.undo(), 900);
    } else if (ctrl && e.code === 'KeyY') {
      e.preventDefault();
      this.toast(this.redo(), 900);
    } else if (ctrl && e.code === 'KeyD') {
      e.preventDefault();
      this.toast(this.duplicate(), 900);
    } else if (ctrl && e.code === 'KeyG') {
      e.preventDefault();
      this.toast(this.group(e.shiftKey ? false : undefined), 1100);
    } else if (ctrl && e.code === 'KeyA') {
      e.preventDefault();
      this.select(this.placed.slice(), false);
      this.toast(`${this.sel.length} selected`, 800);
    } else if (e.code === 'Enter' || e.code === 'NumpadEnter') {
      e.preventDefault();
      this.toast(this.play());
    } else if (e.code === 'Escape') {
      if (this.cancelTool()) {
        e.preventDefault();
        e.stopPropagation(); // the pause menu only when there was nothing to drop
      }
    }
  }

  /** DOM: palette + stick + rewind flash (built on first open). */
  private ensureUi(): void {
    if (this.palette) {
      this.palette.mount();
      return;
    }
    const self = this;
    this.ensureTc();
    this.palette = new Palette({
      get phone() {
        return self.phone;
      },
      arm: (id) => this.arm(id),
      armed: () => this.armedId,
      gizmo: (m) => this.setGizmo(m),
      gizmoMode: () => this.gm,
      snapCycle: () => this.snapCycle(),
      snapLabel: () => this.snapLabel(),
      alignToggle: () => {
        this.align = !this.align;
        this.toast(this.align ? '⟂ New objects tilt with the slope' : '⟂ Align off: upright', 1000);
      },
      aligned: () => this.align,
      undo: () => this.toast(this.undo(), 900),
      redo: () => this.toast(this.redo(), 900),
      duplicate: () => this.toast(this.duplicate(), 900),
      remove: () => this.toast(this.removeSelected(), 900),
      group: () => this.toast(this.group(), 1100),
      play: () => this.toast(this.toggle()),
      close: () => this.toast(this.close()),
      startAs: (id) => this.toast(this.startAs(id), 1200),
      startPlayable: () => this.lay?.start?.playable ?? 'car',
      layoutAction: (a) => this.layoutAction(a),
      status: () => this.statusText(),
    });
    this.palette.mount();
    // phone stick
    const stick = document.createElement('div');
    stick.className = 'ed-stick';
    const base = document.createElement('div');
    base.className = 'ed-base';
    const knob = document.createElement('div');
    knob.className = 'ed-knob';
    base.append(knob);
    stick.append(base);
    this.palette.root.append(stick);
    this.stickEl = base;
    this.knobEl = knob;
    stick.addEventListener('pointerdown', (e) => {
      if (this.stickId >= 0) return;
      e.preventDefault();
      this.stickId = e.pointerId;
      stick.setPointerCapture?.(e.pointerId);
      const r = stick.getBoundingClientRect();
      this.stickCx = e.clientX;
      this.stickCy = e.clientY;
      base.style.left = `${e.clientX - r.left}px`;
      base.style.top = `${e.clientY - r.top}px`;
    });
    stick.addEventListener('pointermove', (e) => {
      if (e.pointerId !== this.stickId) return;
      const dx = e.clientX - this.stickCx;
      const dy = e.clientY - this.stickCy;
      const l = Math.sqrt(dx * dx + dy * dy);
      const k = l > 52 ? 52 / l : 1;
      this.stickX = (dx * k) / 52;
      this.stickY = (-dy * k) / 52;
      knob.style.transform = `translate(${dx * k}px, ${dy * k}px)`;
    });
    const end = (e: PointerEvent) => {
      if (e.pointerId !== this.stickId) return;
      this.stickId = -1;
      this.stickX = this.stickY = 0;
      knob.style.transform = '';
    };
    stick.addEventListener('pointerup', end);
    stick.addEventListener('pointercancel', end);
    const rw = document.createElement('div');
    rw.className = 'ed-rewind';
    rw.textContent = '◀◀ REWIND';
    this.palette.root.append(rw);
    this.rewindEl = rw;
    const sl = document.createElement('div');
    sl.className = 'ed-slate';
    this.palette.root.append(sl);
    this.slateEl = sl;
    this.radial = new Radial(this.palette.root);
    // keys (capture: before the Input's own listener, so ` and Esc can be swallowed)
    const kd = (e: KeyboardEvent) => this.onKey(e);
    window.addEventListener('keydown', kd, true);
    this.keyOff = () => window.removeEventListener('keydown', kd, true);
  }

  /** Layout buttons: save (current name), share code (copied + a link), load (the saved list / a pasted code). */
  layoutAction(a: 'save' | 'code' | 'load' | 'clear' | 'new'): void {
    switch (a) {
      case 'clear':
        this.toast(this.clear());
        break;
      case 'new':
        this.toast(this.fresh());
        break;
      case 'save':
        this.toast(this.lib.save(this.lay?.name), 2200);
        break;
      case 'code': {
        const r = this.lib.code((c) => this.copyCode(c));
        if (r.startsWith('error')) this.toast(r);
        break;
      }
      case 'load':
        this.palette?.showSaved(
          this.lib.layouts.map((x, i) => ({ i: i + 1, name: x.name, n: x.n, flat: x.flat ?? '' })),
          (i) => this.toast(this.lib.load(String(i)), 2000),
          (code) => this.toast(this.lib.load(code), 2000),
          (i) => this.toast(this.lib.remove(String(i)), 1400),
        );
        break;
    }
  }

  /** Copy a share code (and its link) to the clipboard, with a toast either way. */
  copyCode(code: string): void {
    const link = this.lib.link(code);
    const done = (ok: boolean) => this.toast(ok ? `🔗 Copied a link to this layout (${code.length} chars): send it to anyone` : `🔗 ${code}`, ok ? 2600 : 9000);
    try {
      const p = navigator.clipboard?.writeText(link);
      if (p) p.then(() => done(true), () => done(false));
      else done(false);
    } catch {
      done(false);
    }
  }

  private statusText(): string {
    if (this.st === 'play') return `▶ PLAY · ${this.count()} live · \` = BUILD (rewind)`;
    const n = this.count();
    const sel = this.startSel ? ' · 🚩 start selected' : this.sel.length ? ` · ${this.sel.length} selected` : '';
    const armed = this.armedId === START_ID ? ' · 🚩 click to set the start' : this.armedId ? ` · placing ${registry.spawnable(this.armedId)?.name ?? this.armedId}` : '';
    const loading = this.respawnQ.length ? ` · ⏳ ${this.respawnQ.length}` : '';
    const keys = this.phone
      ? ' · hold + drag = box / row'
      : this.padMode
        ? ' · RB place/select · hold D-pad ↓ = palette wheel · LB gizmo · X PLAY'
        : ' · WASD fly · RMB look · LMB place/select · 1 2 3 gizmo · Q/E turn · Enter PLAY';
    return `🏗️ BUILD · ${n}/${this.cap()}${sel}${armed}${loading} · snap ${this.snapLabel()} · ${Math.round(this.cam.speed)} m/s${keys}`;
  }

  // ───────────────────────────── library hooks ─────────────────────────────
  renameLayout(name: string): void {
    if (this.lay) this.lay.name = name;
  }

  /** Open a decoded layout in BUILD (the world is already where it belongs: flat / teleported), framing it. */
  loadLayout(l: Layout): string {
    if (this.st === 'play') this.build();
    if (this.st !== 'build') {
      if (!this.lay) this.newSession();
      const r = this.open();
      if (r.startsWith('error')) return r;
    }
    this.applyLayout(l, true);
    this.snapshot = null;
    this.camSave = null;
    this.ghostN = 0;
    this.overlay?.hideGhost();
    // frame it: behind the centroid (as seen from the start, else from the south), up high enough to see it all
    const a = this.anchor();
    let cx = 0;
    let cz = 0;
    let n = 0;
    for (const o of l.objects) {
      cx += o.p[0];
      cz += o.p[2];
      n++;
    }
    if (n) {
      cx /= n;
      cz /= n;
    }
    let rad = 10;
    for (const o of l.objects) rad = Math.max(rad, Math.sqrt((o.p[0] - cx) ** 2 + (o.p[2] - cz) ** 2));
    const yaw = l.start ? l.start.yaw * DEG : Math.PI; // default: looking north (−Z)
    const d = Math.min(400, rad * 1.3 + 25);
    const tx = a.x + cx;
    const tz = a.z + cz;
    const ty = this.cam.ground(tx, tz);
    this.cam.pos.set(tx - Math.sin(yaw) * d, ty + d * 0.55 + 6, tz - Math.cos(yaw) * d);
    this.cam.lookAt(_v.set(tx, ty, tz));
    this.cursorDirty = true;
    this.ctx.events.emit('editor.loaded', { name: l.name, objects: l.objects.length });
    return `📂 "${l.name}": ${l.objects.length} object${l.objects.length === 1 ? '' : 's'} in BUILD${l.start ? `, start as ${l.start.playable}` : ''} · Enter / play to go`;
  }

  // ───────────────────────────── command helpers ─────────────────────────────
  /** `place start …` / `editor start ahead D`: the start marker at a LOCAL point, facing yawDeg (game convention). */
  setStartFromCommand(p: THREE.Vector3, yawDeg: number): string {
    if (!this.lay) return 'error: no layout';
    const a = this.anchor();
    const before = this.lay.start ? { ...this.lay.start, p: [...this.lay.start.p] as Vec3 } : null;
    this.lay.start = {
      playable: this.lay.start?.playable ?? 'car',
      p: [round3(p.x - a.x), round3(p.y - a.y), round3(p.z - a.z)],
      yaw: round1(yawDeg),
      ...(this.lay.start?.speed ? { speed: this.lay.start.speed } : {}),
    };
    this.hist.push({ kind: 'start', before, after: this.lay.start });
    this.boxesDirty = true;
    this.syncGizmo();
    return `🚩 PLAY starts here as ${this.lay.start.playable}`;
  }

  setStartSpeed(v: number, kmh: boolean): string {
    if (!this.lay?.start) return 'error: no start marker ("put start ahead 5" first)';
    const before = { ...this.lay.start, p: [...this.lay.start.p] as Vec3 };
    const ms = Math.max(0, kmh ? v / 3.6 : v);
    if (ms > 0) this.lay.start.speed = round1(ms);
    else delete this.lay.start.speed;
    this.hist.push({ kind: 'start', before, after: this.lay.start });
    return ms > 0 ? `🚩 PLAY starts rolling at ${Math.round(ms * 3.6)} km/h` : '🚩 PLAY starts standing';
  }

  clearStart(): string {
    if (!this.lay?.start) return 'no start marker';
    this.hist.push({ kind: 'start', before: this.lay.start, after: null });
    delete this.lay.start;
    this.startSel = false;
    this.syncGizmo();
    this.boxesDirty = true;
    return '🚩 start marker removed: PLAY starts under the camera';
  }

  setSnap(v: number): string {
    if (!Number.isFinite(v) || v <= 0) {
      this.snapIdx = -1;
    } else {
      const steps = ED.snapSteps;
      let best = 0;
      for (let i = 1; i < steps.length; i++) if (Math.abs(steps[i] - v) < Math.abs(steps[best] - v)) best = i;
      this.snapIdx = best;
    }
    this.syncGizmo();
    this.cursorDirty = true;
    return `grid snap ${this.snapLabel()}`;
  }

  /** `editor select all|none|<ids…>` */
  selectCommand(args: string[]): string {
    if (this.st !== 'build') return 'error: select works in BUILD';
    const w = args[0] ?? 'none';
    if (w === 'none') {
      this.select([], false);
      return 'selection cleared';
    }
    if (w === 'start') {
      this.selectStart();
      return this.startSel ? 'start marker selected' : 'error: no start marker';
    }
    const list = w === 'all' ? this.placed.slice() : args.map((a) => this.byId.get(Number(a))).filter((p): p is Placed => !!p);
    if (!list.length) return 'error: editor select all | none | start | <id> [<id>…] (ids: "editor status")';
    this.select(list, false);
    return `${list.length} selected`;
  }

  /** `editor delete [all|<ids…>]` (no args = the selection). */
  deleteCommand(args: string[]): string {
    if (this.st !== 'build') return 'error: delete works in BUILD';
    if (!args.length) return this.removeSelected();
    if (args[0] === 'all') return this.clear();
    const n = this.removeObjects(args.map(Number).filter(Number.isFinite));
    return n ? `🗑 deleted ${n}` : 'error: no such ids';
  }

  /** `editor look X Z`: turn the camera toward an ABSOLUTE point. */
  lookAtAbs(x: number, z: number): string {
    if (this.st !== 'build') return 'error: the editor camera works in BUILD';
    const off = this.ctx.origin.offset;
    _v.set(x - off.x, this.cam.ground(x - off.x, z - off.z), z - off.z);
    this.cam.lookAt(_v);
    return `looking at ${Math.round(x)} ${Math.round(z)}`;
  }

  /** `editor cam X Y Z [yaw D] [pitch D]` (ABSOLUTE x / z, yaw game convention, pitch + = up). */
  cameraCommand(args: string[]): string {
    if (this.st !== 'build') return 'error: the editor camera works in BUILD';
    const x = Number(args[0]);
    const y = Number(args[1]);
    const z = Number(args[2]);
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return 'error: editor cam X Y Z [yaw D] [pitch D]';
    const off = this.ctx.origin.offset;
    this.cam.pos.set(x - off.x, y, z - off.z);
    for (let i = 3; i < args.length - 1; i += 2) {
      const v = Number(args[i + 1]);
      if (!Number.isFinite(v)) continue;
      if (args[i] === 'yaw') this.cam.yaw = v * DEG;
      if (args[i] === 'pitch') this.cam.pitch = Math.max(-1.5, Math.min(1.5, v * DEG));
    }
    return `editor camera at ${Math.round(x)} ${Math.round(y)} ${Math.round(z)}`;
  }

  // ───────────────────────────── origin shift ─────────────────────────────
  private onShift(dx: number, dz: number): void {
    for (const p of this.placed) {
      p.bx -= dx;
      p.bz -= dz;
    }
    this.hit.p.x -= dx;
    this.hit.p.z -= dz;
    // the camera is shifted by the rig (override.shift) while it is live; keep it right when it is not
    if (!this.cam.live) this.cam.shift(dx, dz);
    this.boxesDirty = true;
    this.cursorDirty = true;
  }

  // ───────────────────────────── video maker ─────────────────────────────
  json(): Record<string, unknown> {
    return {
      state: this.st,
      objects: this.count(),
      cap: this.cap(),
      selected: this.sel.map((p) => p.o.id),
      armed: this.armedId,
      gizmo: this.gm,
      snap: this.snapStep(),
      undo: this.hist.size,
      loading: this.respawnQ.length,
      start: this.lay?.start ?? null,
      name: this.lay?.name ?? null,
      anchor: this.lay?.world.anchor ?? null,
      plays: this.plays,
      builds: this.builds,
      ghost: this.ghostN,
      camera: this.st === 'build' ? { x: fix1(this.cam.pos.x + this.ctx.origin.offset.x), y: fix1(this.cam.pos.y), z: fix1(this.cam.pos.z + this.ctx.origin.offset.z), yaw: fix1(this.cam.yaw / DEG) } : null,
    };
  }

  /** `place` helper: a point `ahead` m along the view (or the player's heading), on the surface (LOCAL). */
  aheadPoint(dist: number, out: THREE.Vector3): { yaw: number } {
    const { ctx } = this;
    let x: number;
    let y: number;
    let z: number;
    let yaw: number;
    if (this.st === 'build') {
      x = this.cam.pos.x;
      y = this.cam.pos.y;
      z = this.cam.pos.z;
      yaw = this.cam.yaw;
    } else {
      const h = ctx.control.handoff();
      x = h.position.x;
      y = h.position.y;
      z = h.position.z;
      yaw = h.yaw;
    }
    const px = x + Math.sin(yaw) * dist;
    const pz = z + Math.cos(yaw) * dist;
    out.set(px, this.surfaceAt(px, pz, Math.max(y, this.cam.ground(px, pz) + 2)), pz);
    return { yaw };
  }

  /** `place` / commands: resolve a type query (G04's resolver), else null. */
  resolveType(q: string): string | null {
    const d = resolveSpawnable(q);
    return d ? d.id : null;
  }

  dispose(): void {
    this.listen(false);
    this.keyOff?.();
    for (const off of this.offs) off();
    this.offs.length = 0;
    for (const p of this.placed) this.ops.despawn(p);
    this.placed.length = 0;
    this.byId.clear();
    this.tc?.detach();
    this.tc?.dispose();
    this.tcHelper?.removeFromParent();
    this.proxy.removeFromParent();
    this.overlay?.dispose();
    this.palette?.dispose();
    this.cam.stop(0);
    this.ctx.cameraRig.yield?.('editor', false);
    document.getElementById('ui-root')?.classList.remove('g06-editor');
  }
}

// ───────────────────────────── helpers ─────────────────────────────
function dist2(p: Placed, c: THREE.Vector3): number {
  return (p.bx - c.x) ** 2 + (p.bz - c.z) ** 2;
}

function round1(v: number): number {
  return Math.round(v * 10) / 10;
}

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

function round3(v: number): number {
  return Math.round(v * 1000) / 1000;
}

function fix1(v: number): number {
  return Math.round(v * 10) / 10;
}

function sameObj(a: LayoutObject, b: LayoutObject | undefined): boolean {
  if (!b) return false;
  return JSON.stringify(a) === JSON.stringify(b);
}

function opLabel(op: EditOp): string {
  switch (op.kind) {
    case 'add':
      return `(add ${op.objs.length})`;
    case 'remove':
      return `(delete ${op.objs.length})`;
    case 'change':
      return `(edit ${op.after.length})`;
    case 'start':
      return '(start marker)';
  }
}
