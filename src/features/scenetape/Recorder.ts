/**
 * FR-0031 · RECORD ONCE: what the renderer would draw, written down once per simulation tick.
 *
 * Nothing here knows a car from a cloud. After each tick the scene graph is walked the way three's renderer walks it
 * (visible objects on the camera's layers) and everything a draw depends on is compared with what the tape already
 * holds: world matrices, geometry buffers (by `version`, then by content: only the changed range is written),
 * instance / batch / bone data, materials (parameters, shader sources, the sources an onBeforeCompile hook produced:
 * shaderTap.ts), every uniform value, textures (pixels of canvases and data textures, render targets read back), lights,
 * fog, background, exposure, the camera, the extra film cameras, what the player controls. The first tick writes the
 * whole visible scene; every later tick only what changed. Things that appear later are written when they appear.
 *
 * So the same code records vehicles, aircraft, ships, people, debris, breaking buildings and bridges, fire, smoke and
 * particles (their buffers and clocks), water, sky and weather: they are all meshes, buffers and uniforms by then.
 * What it cannot see is listed in `report.notes` (the recorder prints it).
 *
 * While a tape is armed, hand-made frustum culling answers "visible" outside renders (Wide below): a replay camera may
 * look where the take's camera never did.
 */
import * as THREE from 'three';
import { cameraFollowers } from '../../camera/pip/followers';
import { LIVE_PIP } from '../../camera/pip/PipRenderer';
import { CONFIG } from '../../config';
import { tickPools } from '../../core/InstancedPool';
import { HEAT_WORLD } from '../../fx/blast/HeatHaze';
import type { GameContext } from '../../game/contracts';
import {
  arrName, KIND_END, KIND_HEAD, KIND_TICK, TAPE_VERSION, TapeWriter,
  type AttrRef, type BufDef, type CellDef, type Enc, type GeoDef, type LightDef, type MatDef, type ObjDef, type PipDef, type TapeHead, type TexDef, type TickJson,
} from './format';
import { adoptHook, hasShaderHook, installShaderTap, tappedShader } from './shaderTap';

type Arr = ArrayBufferView & ArrayLike<number> & { BYTES_PER_ELEMENT: number; length: number };
type Bits = Uint8Array | Uint16Array | Uint32Array;
type Cell = { value: unknown };
type Any = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

/** A record is closed and sent once it holds this much bulk data (the first tick is many records). */
const FLUSH_BYTES = 24 << 20;
/** Render targets used as textures have no "changed" flag: they are read back again every this many ticks. */
const RT_EVERY = 15;
const RT_MAX = 4096;
/** Uniform cells that carry the camera (the player feeds them from ITS camera). */
export const CAM_POS = 1, CAM_WORLD = 2, CAM_VIEW = 3, CAM_PROJ = 4, CAM_PROJ_INV = 5, CAM_VIEW_PROJ = 6;
/** Ground heights written into the head: GROUND_N² samples, GROUND_STEP m apart, centred on what the player controls. */
const GROUND_N = 129;
const GROUND_STEP = 8;

// ── hand-made culling sees everything while a tape is armed ──
const wide = { on: false, drawing: 0, patched: false };
type Test = (this: THREE.Frustum, a: never) => boolean;

function patchFrustum(scene: THREE.Scene): void {
  if (wide.patched) return;
  wide.patched = true;
  const proto = THREE.Frustum.prototype as unknown as Record<string, Test>;
  for (const k of ['intersectsSphere', 'intersectsBox', 'containsPoint']) {
    const orig = proto[k];
    if (typeof orig !== 'function') continue;
    proto[k] = function (this: THREE.Frustum, a: never): boolean {
      // inside a render (three's own culling, the shadow pass) the test is exact
      if (wide.on && wide.drawing === 0) return true;
      return orig.call(this, a);
    };
  }
  type Hook = (...a: unknown[]) => void;
  const s = scene as unknown as { onBeforeRender: Hook; onAfterRender: Hook };
  const before = s.onBeforeRender;
  const after = s.onAfterRender;
  s.onBeforeRender = function (this: unknown, ...a: unknown[]) {
    wide.drawing++;
    before.apply(this, a);
  };
  s.onAfterRender = function (this: unknown, ...a: unknown[]) {
    after.apply(this, a);
    if (wide.drawing > 0) wide.drawing--;
  };
}

interface BufRec {
  id: number;
  /** A BufferAttribute / InterleavedBuffer (`array`) or a DataTexture (`image.data`), both with `version`; null = a raw array. */
  holder: Any | null;
  tex: boolean;
  arr: Arr;
  n: number;
  version: number;
  shadow: Bits | null;
  stamp: number;
  refs: number;
}
interface GeoRec {
  id: number;
  geo: THREE.BufferGeometry;
  names: string[];
  attrs: unknown[];
  index: unknown;
  bufs: BufRec[];
  d0: number;
  d1: number;
  ic: number;
  bx: number;
  by: number;
  bz: number;
  br: number;
  stamp: number;
  refs: number;
}
interface TexRec {
  id: number;
  tex: Any;
  version: number;
  rt: boolean;
  shadow: Bits | null;
  read: number;
  stamp: number;
  tf: number[];
}
interface CellRec {
  id: number;
  cell: Cell;
  stamp: number;
  /** Numeric signature of the value (fast compare), or null = compare `str`. */
  sig: number[] | null;
  str: string;
  /** A long typed array (light / heat tables): a copy, compared by content. */
  big: Bits | null;
  bound: number;
}
interface MatRec {
  id: number;
  mat: Any;
  stamp: number;
  version: number;
  ps: string;
  watch: number[];
  /** Where its cells live: material.uniforms, or the uniforms object its hook left (null = none). */
  uni: Record<string, Cell> | null;
  names: string[];
  cells: CellRec[];
  texs: TexRec[];
  hooked: boolean;
  tapped: unknown;
}
interface ObjRec {
  id: number;
  o: Any;
  kind: string;
  stamp: number;
  shown: boolean;
  m: Float32Array;
  geo: GeoRec | null;
  geoSrc: unknown;
  matSrc: unknown;
  mats: MatRec[];
  flags: number;
  ro: number;
  n: number;
  im: BufRec | null;
  icSrc: unknown;
  ic: BufRec | null;
  sk: BufRec | null;
  ride: number;
  /** BatchedMesh: matrices / colours data, hashes of its instance and geometry tables. */
  bm: BufRec | null;
  bc: BufRec | null;
  bih: number;
  bgh: number;
}
interface LightRec {
  id: number;
  l: Any;
  stamp: number;
  s: Float64Array;
  known: boolean;
}

export interface TapeReport {
  ticks: number;
  bytes: number;
  records: number;
  objects: number;
  geometries: number;
  materials: number;
  textures: number;
  cells: number;
  lights: number;
  /** ms spent recording (all ticks) · the first tick alone. */
  ms: number;
  firstMs: number;
  error: string | null;
  /** What the tape does not hold (kind: count), for the recorder's log. */
  notes: Record<string, number>;
}

export interface TapeBeginOptions {
  /** Where records are POSTed (the recorder's port); '' = kept in memory (`chunks()`). */
  sink?: string;
  /** Expected ticks (0 = until end()). */
  ticks?: number;
  /** Seconds per tick (default: the engine's film tick). */
  tickS?: number;
  quality?: string;
  game?: number | string;
  build?: string;
  take?: Record<string, unknown>;
}

const _v3 = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _s3 = new THREE.Vector3();
const _col = new THREE.Color();
const _eu = new THREE.Euler();
const _sz = new THREE.Vector2();
const r4 = (x: number): number => Math.round(x * 1e4) / 1e4;
const r6 = (x: number): number => Math.round(x * 1e6) / 1e6;
const LIGHT_N = 32;
const _ls = new Float64Array(LIGHT_N);

const SKIP_PROPS = new Set(['uuid', 'type', 'userData', 'version', 'uniforms', 'uniformsGroups', 'clippingPlanes', 'defaultAttributeValues', 'index0AttributeName', '_listeners', 'isMaterial', 'id']);
/** three's shader library entry per built-in material type (its own uniforms are not "added by a hook"). */
const LIB: Record<string, string> = {
  MeshDepthMaterial: 'depth', MeshDistanceMaterial: 'distanceRGBA', MeshNormalMaterial: 'normal', MeshBasicMaterial: 'basic', MeshLambertMaterial: 'lambert',
  MeshPhongMaterial: 'phong', MeshToonMaterial: 'toon', MeshStandardMaterial: 'physical', MeshPhysicalMaterial: 'physical', MeshMatcapMaterial: 'matcap',
  LineBasicMaterial: 'basic', LineDashedMaterial: 'dashed', PointsMaterial: 'points', ShadowMaterial: 'shadow', SpriteMaterial: 'sprite',
};

/** The three class the replay builds for this material (a game subclass → the three class it extends). */
function typeOf(m: Any): string {
  const t = String(m.type || '');
  if (typeof (THREE as Any)[t] === 'function') return t;
  for (const k of ['RawShaderMaterial', 'ShaderMaterial', 'MeshPhysicalMaterial', 'MeshStandardMaterial', 'MeshLambertMaterial', 'MeshPhongMaterial', 'MeshToonMaterial', 'MeshMatcapMaterial',
    'MeshBasicMaterial', 'MeshDepthMaterial', 'MeshDistanceMaterial', 'MeshNormalMaterial', 'PointsMaterial', 'LineDashedMaterial', 'LineBasicMaterial', 'SpriteMaterial', 'ShadowMaterial']) {
    if (m['is' + k] === true) return k;
  }
  return 'MeshBasicMaterial';
}

function bitsOf(a: Arr): Bits {
  const b = a.BYTES_PER_ELEMENT;
  if (b === 4) return new Uint32Array(a.buffer as ArrayBuffer, a.byteOffset, a.length);
  if (b === 2) return new Uint16Array(a.buffer as ArrayBuffer, a.byteOffset, a.length);
  if (b === 8) return new Uint32Array(a.buffer as ArrayBuffer, a.byteOffset, a.length * 2);
  return new Uint8Array(a.buffer as ArrayBuffer, a.byteOffset, a.length);
}

export class TapeRecorder {
  recording = false;
  private armed = false;
  private readonly w = new TapeWriter();
  private j: TickJson = { i: 0 };
  private tick = -1;
  private stamp = 0;
  private ids = 1;
  private first = true;
  /** The tick being captured was rendered (render hooks ran, pools were uploaded). */
  private drawnTick = true;
  private opts: TapeBeginOptions = {};
  private objs = new WeakMap<object, ObjRec>();
  private geos = new WeakMap<object, GeoRec>();
  private bufs = new WeakMap<object, BufRec>();
  private texs = new WeakMap<object, TexRec>();
  private cells = new WeakMap<object, CellRec>();
  private mats = new WeakMap<object, MatRec>();
  private lights = new WeakMap<object, LightRec>();
  private readonly strs = new Map<string, number>();
  private shown: ObjRec[] = [];
  private lightList: LightRec[] = [];
  private mxList: ObjRec[] = [];
  private followers = new Set<object>();
  private readonly camPos = new Float32Array(3);
  private readonly camMats: THREE.Matrix4[] = [new THREE.Matrix4(), new THREE.Matrix4(), new THREE.Matrix4(), new THREE.Matrix4(), new THREE.Matrix4()];
  private sceneStr = '';
  private mountStr = '';
  private heatOn = false;
  private pipOn = false;
  private standGeo: THREE.BufferGeometry | null = null;
  private canvas: HTMLCanvasElement | null = null;
  private c2d: CanvasRenderingContext2D | null = null;
  // transport
  private chain: Promise<void> = Promise.resolve();
  private pending = 0;
  private seq = 0;
  private mem: Uint8Array<ArrayBuffer>[] = [];
  private waiters: (() => void)[] = [];
  readonly report: TapeReport = { ticks: 0, bytes: 0, records: 0, objects: 0, geometries: 0, materials: 0, textures: 0, cells: 0, lights: 0, ms: 0, firstMs: 0, error: null, notes: {} };

  constructor(private readonly ctx: GameContext) {}

  /** Before the scene runs: from now on nothing is culled by hand, so the tape will hold what any camera could see. */
  arm(on = true): void {
    this.armed = on;
    if (on) {
      patchFrustum(this.ctx.engine.scene);
      installShaderTap();
    }
    wide.on = on || this.recording;
  }

  get isArmed(): boolean {
    return this.armed;
  }

  begin(o: TapeBeginOptions = {}): string {
    if (this.recording) return 'error: a tape is already recording';
    this.arm(true);
    this.opts = o;
    // a tape knows nothing of the tape before it: everything is defined again (ids, objects, buffers, materials, cells)
    this.objs = new WeakMap();
    this.geos = new WeakMap();
    this.bufs = new WeakMap();
    this.texs = new WeakMap();
    this.cells = new WeakMap();
    this.mats = new WeakMap();
    this.lights = new WeakMap();
    this.strs.clear();
    this.shown = [];
    this.lightList = [];
    this.mxList = [];
    this.ids = 1;
    this.stamp = 0;
    this.recording = true;
    this.first = true;
    this.tick = -1;
    this.sceneStr = '';
    this.mountStr = '';
    this.heatOn = false;
    this.pipOn = false;
    this.seq = 0;
    this.pending = 0;
    this.mem = [];
    this.chain = Promise.resolve();
    Object.assign(this.report, { ticks: 0, bytes: 0, records: 0, objects: 0, geometries: 0, materials: 0, textures: 0, cells: 0, lights: 0, ms: 0, firstMs: 0, error: null, notes: {} });
    this.followers = new Set();
    for (const f of cameraFollowers()) this.followers.add(f.obj);
    return 'tape: recording from the next tick';
  }

  /** Bytes made but not delivered yet. */
  get backlog(): number {
    return this.pending;
  }

  /** Wait until the recorder has taken (almost) everything: the loop calls it so records do not pile up in memory. */
  settle(max = 48 << 20): Promise<void> {
    if (this.pending <= max || this.report.error) return Promise.resolve();
    return new Promise((res) => this.waiters.push(res));
  }

  /** Stop: the END record, then every record delivered. */
  async end(): Promise<TapeReport> {
    if (this.recording) {
      this.recording = false;
      this.send(this.w.finish(KIND_END, { ticks: this.report.ticks, notes: this.report.notes }));
    }
    this.armed = false;
    wide.on = false;
    await this.chain;
    this.release();
    return { ...this.report, notes: { ...this.report.notes } };
  }

  /** The records of a tape kept in memory (no sink). */
  chunks(): Uint8Array<ArrayBuffer>[] {
    return this.mem;
  }

  private release(): void {
    this.shown = [];
    this.lightList = [];
    this.mxList = [];
    this.strs.clear();
    this.followers.clear();
  }

  private note(what: string): void {
    this.report.notes[what] = (this.report.notes[what] ?? 0) + 1;
  }

  private send(rec: Uint8Array<ArrayBuffer>): void {
    this.report.bytes += rec.length;
    this.report.records++;
    const sink = this.opts.sink ?? '';
    if (!sink) {
      this.mem.push(rec);
      return;
    }
    const n = this.seq++;
    this.pending += rec.length;
    this.chain = this.chain.then(async () => {
      try {
        if (!this.report.error) {
          const r = await fetch(`${sink}?seq=${n}`, { method: 'POST', body: rec, cache: 'no-store' });
          if (!r.ok) throw new Error(`the recorder answered ${r.status}`);
        }
      } catch (err) {
        this.report.error ??= `tape record ${n} did not reach the recorder: ${(err as Error)?.message ?? err}`;
      } finally {
        this.pending -= rec.length;
        if (this.waiters.length && (this.pending <= 48 << 20 || this.report.error)) for (const w of this.waiters.splice(0)) w();
      }
    });
  }

  private flush(end: boolean): void {
    const j = this.j;
    const mx = this.mxList;
    if (mx.length) {
      const ids = new Uint32Array(mx.length);
      const f = new Float32Array(mx.length * 16);
      for (let i = 0; i < mx.length; i++) {
        ids[i] = mx[i].id;
        f.set(mx[i].m, i * 16);
      }
      j.mx = { n: mx.length, off: this.w.put(ids), off2: this.w.put(f) };
      mx.length = 0;
    }
    if (end) j.e = 1;
    this.send(this.w.finish(KIND_TICK, j));
    this.j = { i: this.tick };
  }

  // ── one tick ──
  /** After a simulation tick (drawn = its picture was rendered: pools, matrices and render hooks are up to date). */
  capture(drawn: boolean): void {
    if (!this.recording || this.report.error) return;
    const { ctx } = this;
    const e = ctx.engine;
    const t0 = performance.now();
    try {
      const cam = e.camera;
      this.drawnTick = drawn;
      if (!drawn) {
        tickPools(cam);
        if (e.scene.matrixWorldAutoUpdate) e.scene.updateMatrixWorld();
        if (cam.parent === null) cam.updateMatrixWorld();
      }
      this.tick++;
      this.stamp++;
      this.j = { i: this.tick };
      if (this.first) this.head();
      // the camera as cells / riders may carry it
      const ce = cam.matrixWorld.elements;
      this.camPos[0] = ce[12];
      this.camPos[1] = ce[13];
      this.camPos[2] = ce[14];
      this.camMats[0].copy(cam.matrixWorld);
      this.camMats[1].copy(cam.matrixWorldInverse);
      this.camMats[2].copy(cam.projectionMatrix);
      this.camMats[3].copy(cam.projectionMatrixInverse);
      this.camMats[4].multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);

      this.walk(e.scene, cam.layers);
      // what was drawn last tick and is not any more
      const sh = this.shown;
      let k = 0;
      for (let i = 0; i < sh.length; i++) {
        const r = sh[i];
        if (r.stamp === this.stamp) sh[k++] = r;
        else {
          r.shown = false;
          (this.j.hide ??= []).push(r.id);
        }
      }
      sh.length = k;
      this.lightsTick();
      this.sceneTick();
      this.camerasTick();
      this.flush(true);
      this.report.ticks = this.tick + 1;
    } catch (err) {
      this.report.error ??= `tape: tick ${this.tick} could not be recorded: ${(err as Error)?.message ?? err}`;
      console.error('[scenetape]', err);
    }
    const ms = performance.now() - t0;
    this.report.ms += ms;
    if (this.first) {
      this.first = false;
      this.report.firstMs = ms;
    }
  }

  private head(): void {
    const { ctx } = this;
    const o = this.opts;
    let ground: TapeHead['ground'] = null;
    try {
      const h = ctx.control.handoff();
      const n = GROUND_N, step = GROUND_STEP, half = ((n - 1) / 2) * step;
      const lx = Math.round(h.position.x / step) * step - half;
      const lz = Math.round(h.position.z / step) * step - half;
      const g = new Float32Array(n * n);
      for (let iz = 0; iz < n; iz++) for (let ix = 0; ix < n; ix++) g[iz * n + ix] = ctx.world.groundHeightAt(lx + ix * step, lz + iz * step);
      ground = { n, step, x0: lx + ctx.origin.offset.x, z0: lz + ctx.origin.offset.z, off: this.w.put(g) };
    } catch {
      ground = null;
    }
    const head: TapeHead = {
      version: TAPE_VERSION,
      tickS: o.tickS ?? (ctx.engine.realDt > 0 ? ctx.engine.realDt : 1 / 30),
      ticks: o.ticks ?? 0,
      game: o.game ?? 0,
      build: o.build ?? '',
      quality: o.quality ?? '',
      take: o.take ?? {},
      ground,
    };
    this.send(this.w.finish(KIND_HEAD, head));
  }

  private walk(o: THREE.Object3D, layers: THREE.Layers): void {
    if (!o.visible) return;
    const a = o as Any;
    if (a.isMesh === true || a.isLine === true || a.isPoints === true || a.isSprite === true) {
      if (o.layers.test(layers) && a.userData.tapeIgnore !== true) this.see(a);
    } else if (a.isLight === true) {
      if (o.layers.test(layers)) this.seeLight(a);
    }
    const ch = o.children;
    for (let i = 0; i < ch.length; i++) this.walk(ch[i], layers);
  }

  // ── objects ──
  private see(o: Any): void {
    if (this.w.size > FLUSH_BYTES) this.flush(false);
    let r = this.objs.get(o);
    if (r === undefined) {
      r = this.defObject(o);
      this.objs.set(o, r);
    }
    if (r.kind === '') return; // not recordable (noted once)
    const st = this.stamp;
    r.stamp = st;
    // A tick that was not drawn never ran this object's own render hook (the sky dome and the meteors place themselves
    // around the camera there, moon fragments and the avatar decide what to show): run it now, as a render would.
    if (!this.drawnTick && Object.prototype.hasOwnProperty.call(o, 'onBeforeRender') && typeof o.onBeforeRender === 'function') {
      try {
        const e = this.ctx.engine;
        o.onBeforeRender(e.renderer, e.scene, e.camera, o.geometry, Array.isArray(o.material) ? o.material[0] : o.material, null);
      } catch {
        this.note('a render hook could not run on an undrawn tick');
      }
    }
    if (!r.shown) {
      r.shown = true;
      this.shown.push(r);
      (this.j.show ??= []).push(r.id);
    }
    const e = o.matrixWorld.elements as number[];
    const m = r.m;
    let diff = false;
    for (let k = 0; k < 16; k++) {
      const v = Math.fround(e[k]);
      if (m[k] !== v) {
        m[k] = v;
        diff = true;
      }
    }
    if (diff) {
      this.mxList.push(r);
      if (r.ride === 0 && m[12] === this.camPos[0] && m[13] === this.camPos[1] && m[14] === this.camPos[2]) {
        r.ride = 1;
        (this.j.ride ??= []).push([r.id, 1]);
      }
    }
    let up: ObjDef | null = null;
    if (o.geometry !== r.geoSrc && r.kind !== 'sprite') {
      this.unrefGeo(r.geo);
      r.geoSrc = o.geometry;
      r.geo = this.geoOf(o.geometry);
      r.geo.refs++;
      (up ??= { id: r.id }).g = r.geo.id;
    }
    if (r.geo) this.touchGeo(r.geo);
    const mat = o.material;
    if (mat !== r.matSrc || (Array.isArray(mat) && this.matsMoved(mat, r.mats))) {
      r.matSrc = mat;
      (up ??= { id: r.id }).m = this.bindMats(r, o);
    }
    const ms = r.mats;
    for (let i = 0; i < ms.length; i++) this.touchMat(ms[i], o);
    const flags = (o.castShadow ? 1 : 0) | (o.receiveShadow ? 2 : 0) | (o.frustumCulled ? 4 : 0);
    if (flags !== r.flags) (up ??= { id: r.id }).f = r.flags = flags;
    if (o.renderOrder !== r.ro) (up ??= { id: r.id }).ro = r.ro = o.renderOrder;
    if (r.kind === 'inst') {
      if (o.count !== r.n) (up ??= { id: r.id }).n = r.n = o.count;
      if (r.im) {
        if (r.im.holder !== o.instanceMatrix) {
          r.im = this.bufOf(o.instanceMatrix, false);
          (up ??= { id: r.id }).im = r.im.id;
        }
        this.touchBuf(r.im);
      }
      if (o.instanceColor !== r.icSrc) {
        r.icSrc = o.instanceColor;
        r.ic = o.instanceColor ? this.bufOf(o.instanceColor, false) : null;
        (up ??= { id: r.id }).ic = r.ic ? r.ic.id : -1;
      }
      if (r.ic) this.touchBuf(r.ic);
    } else if (r.kind === 'skin') {
      const sk = o.skeleton;
      if (sk && r.sk) {
        sk.update();
        this.touchBuf(r.sk); // (a raw array: compared by content)
      }
    } else if (r.kind === 'batch') this.batchTick(r, o, up ?? (up = { id: r.id }));
    if (up !== null && Object.keys(up).length > 1) (this.j.ou ??= []).push(up);
  }

  private matsMoved(list: unknown[], recs: MatRec[]): boolean {
    if (list.length !== recs.length) return true;
    for (let i = 0; i < list.length; i++) if (recs[i].mat !== list[i]) return true;
    return false;
  }

  private bindMats(r: ObjRec, o: Any): number | number[] {
    const mat = o.material;
    r.mats.length = 0;
    if (Array.isArray(mat)) {
      const ids: number[] = [];
      for (const m of mat) {
        const mr = this.matOf(m, o);
        r.mats.push(mr);
        ids.push(mr.id);
      }
      return ids;
    }
    const mr = this.matOf(mat, o);
    r.mats.push(mr);
    return mr.id;
  }

  private defObject(o: Any): ObjRec {
    const r: ObjRec = {
      id: this.ids++, o, kind: '', stamp: 0, shown: false, m: new Float32Array(16), geo: null, geoSrc: null, matSrc: null, mats: [],
      flags: 0, ro: 0, n: 0, im: null, icSrc: null, ic: null, sk: null, ride: 0, bm: null, bc: null, bih: 0, bgh: 0,
    };
    const kind = o.isSprite ? 'sprite' : o.isBatchedMesh ? 'batch' : o.isInstancedMesh ? 'inst' : o.isSkinnedMesh ? 'skin' : o.isMesh ? 'mesh'
      : o.isLineSegments ? 'lseg' : o.isLineLoop ? 'lloop' : o.isLine ? 'line' : o.isPoints ? 'points' : '';
    if (!kind || !o.material || (kind !== 'sprite' && !(o.geometry && o.geometry.isBufferGeometry))) {
      this.note(`object not recorded (${o.type || 'unknown'})`);
      return r;
    }
    if (kind !== 'sprite' && o.geometry.morphAttributes && Object.keys(o.geometry.morphAttributes).length) this.note('morph targets not recorded (drawn in their base shape)');
    const d: ObjDef = { id: r.id, k: kind };
    if (kind !== 'sprite') {
      r.geoSrc = o.geometry;
      r.geo = this.geoOf(o.geometry);
      r.geo.refs++;
      d.g = r.geo.id;
    } else d.sc = [o.center?.x ?? 0.5, o.center?.y ?? 0.5];
    r.matSrc = o.material;
    d.m = this.bindMats(r, o);
    d.f = r.flags = (o.castShadow ? 1 : 0) | (o.receiveShadow ? 2 : 0) | (o.frustumCulled ? 4 : 0);
    d.ro = r.ro = o.renderOrder;
    d.ly = o.layers.mask;
    if (o.customDepthMaterial) d.cd = this.matOf(o.customDepthMaterial, o).id;
    const owner = o.userData?.owner ?? o.userData?.perfOwner;
    if (typeof owner === 'string') d.ow = owner;
    if (kind === 'inst') {
      d.n = r.n = o.count;
      r.im = this.bufOf(o.instanceMatrix, false);
      d.im = r.im.id;
      r.icSrc = o.instanceColor;
      r.ic = o.instanceColor ? this.bufOf(o.instanceColor, false) : null;
      d.ic = r.ic ? r.ic.id : -1;
      if (o.morphTexture) this.note('instanced morphs not recorded');
    } else if (kind === 'skin') {
      const sk = o.skeleton;
      if (sk && sk.boneMatrices) {
        sk.update();
        r.sk = this.rawBuf(sk.boneMatrices as Arr);
        d.sk = { b: r.sk.id, bm: Array.from(o.bindMatrix.elements as number[]), bi: Array.from(o.bindMatrixInverse.elements as number[]), mode: String(o.bindMode ?? 'attached') };
      } else d.k = r.kind = 'mesh';
    } else if (kind === 'batch') this.batchDef(r, o, d);
    // what rides on the camera: its children · the registered followers (ocean grid, rain volume, lens drops)
    for (let p: Any | null = o; p; p = p.parent) {
      if (p === this.ctx.engine.camera) r.ride = 3;
      else if (this.followers.has(p)) r.ride = 2;
      if (r.ride) break;
    }
    if (r.ride) (this.j.ride ??= []).push([r.id, r.ride]);
    r.kind = d.k ?? kind;
    (this.j.obj ??= []).push(d);
    this.report.objects++;
    // (its first matrix goes out with this tick: r.m is all zero, so see() finds it changed)
    return r;
  }

  // ── BatchedMesh: three's own per-camera culling / sorting runs again in the replay, on the recorded tables ──
  private batchDef(r: ObjRec, o: Any, d: ObjDef): void {
    const mt = o._matricesTexture, ct = o._colorsTexture;
    const x = d as Any;
    if (!mt?.image?.data) {
      d.k = 'mesh';
      this.note('batched mesh without a matrices texture');
      return;
    }
    r.bm = this.bufOf(mt, true);
    r.bc = ct?.image?.data ? this.bufOf(ct, true) : null;
    x.bt = { mi: o._maxInstanceCount | 0, mb: r.bm.id, cb: r.bc ? r.bc.id : -1, pf: o.perObjectFrustumCulled !== false, so: o.sortObjects !== false };
    r.bih = r.bgh = NaN;
    this.batchTick(r, o, d);
  }

  private batchTick(r: ObjRec, o: Any, up: ObjDef): void {
    if (!r.bm) return;
    if (r.bm.holder !== o._matricesTexture) {
      // (setInstanceCount made new textures: the batch is defined again under a new id)
      this.objs.delete(o);
      r.kind = '';
      return;
    }
    this.touchBuf(r.bm);
    if (r.bc) this.touchBuf(r.bc);
    const ii = o._instanceInfo as { visible: boolean; active: boolean; geometryIndex: number }[];
    const gi = o._geometryInfo as Any[];
    let h = ii.length;
    for (let i = 0; i < ii.length; i++) {
      const x = ii[i];
      h = (Math.imul(h, 31) + ((x.visible ? 1 : 0) | (x.active ? 2 : 0)) + x.geometryIndex * 4) | 0;
    }
    if (h !== r.bih) {
      r.bih = h;
      const flat: number[] = [];
      for (let i = 0; i < ii.length; i++) flat.push((ii[i].visible ? 1 : 0) | (ii[i].active ? 2 : 0), ii[i].geometryIndex);
      (up as Any).bi = flat;
    }
    let g = gi.length;
    for (let i = 0; i < gi.length; i++) g = (Math.imul(g, 31) + gi[i].start * 7 + gi[i].count + (gi[i].active ? 1 : 0)) | 0;
    if (g !== r.bgh) {
      r.bgh = g;
      (up as Any).bg = gi.map((x) => {
        const out: Any = {};
        for (const k in x) {
          const v = x[k];
          if (typeof v === 'number' || typeof v === 'boolean') out[k] = v;
          else if (v && v.isBox3) out[k] = { box: [v.min.x, v.min.y, v.min.z, v.max.x, v.max.y, v.max.z] };
          else if (v && v.isSphere) out[k] = { sph: [v.center.x, v.center.y, v.center.z, v.radius] };
          else if (v === null) out[k] = null;
        }
        return out;
      });
    }
  }

  // ── buffers ──
  private bufOf(holder: Any, tex: boolean): BufRec {
    let r = this.bufs.get(holder);
    if (r !== undefined) return r;
    const arr = (tex ? holder.image.data : holder.array) as Arr;
    r = { id: this.ids++, holder, tex, arr, n: arr.length, version: holder.version | 0, shadow: null, stamp: this.stamp, refs: 0 };
    this.bufs.set(holder, r);
    this.defBuf(r);
    return r;
  }

  private rawBuf(arr: Arr): BufRec {
    const r: BufRec = { id: this.ids++, holder: null, tex: false, arr, n: arr.length, version: 0, shadow: null, stamp: this.stamp, refs: 0 };
    this.defBuf(r);
    return r;
  }

  private defBuf(r: BufRec): void {
    const h = r.holder;
    const d: BufDef = { id: r.id, a: arrName(r.arr), n: r.n, off: this.w.put(r.arr), s: 0, c: r.n };
    if (h === null || r.tex) d.raw = true;
    else if (h.isInterleavedBuffer) {
      d.il = h.stride | 0;
      d.ins = h.isInstancedInterleavedBuffer ? h.meshPerAttribute | 0 || 1 : 0;
    } else {
      d.sz = h.itemSize | 0;
      d.nm = h.normalized === true;
      d.ins = h.isInstancedBufferAttribute ? h.meshPerAttribute | 0 || 1 : 0;
      if (h.gpuType !== undefined && h.gpuType !== THREE.FloatType) d.gt = h.gpuType;
    }
    (this.j.buf ??= []).push(d);
  }

  private touchBuf(r: BufRec): void {
    if (r.stamp === this.stamp) return;
    r.stamp = this.stamp;
    const h = r.holder;
    if (h !== null) {
      const v = h.version | 0;
      if (v === r.version) return;
      r.version = v;
      const arr = (r.tex ? h.image.data : h.array) as Arr;
      if (arr !== r.arr || arr.length !== r.n) {
        // a new / longer array behind the same attribute
        r.arr = arr;
        r.n = arr.length;
        r.shadow = null;
        this.defBuf(r);
        return;
      }
    }
    const bits = bitsOf(r.arr);
    const per = r.arr.BYTES_PER_ELEMENT === 8 ? 2 : 1;
    let sh = r.shadow;
    if (sh === null) {
      // its first change: it is a dynamic buffer from now on (a copy is kept to find what changed)
      if (h === null) {
        // raw arrays (bones) have no version: keep the copy from the start
        sh = r.shadow = bits.slice();
        return;
      }
      r.shadow = bits.slice();
      (this.j.buf ??= []).push({ id: r.id, off: this.w.put(r.arr), s: 0, c: r.n });
      return;
    }
    let lo = 0;
    const n = bits.length;
    while (lo < n && bits[lo] === sh[lo]) lo++;
    if (lo === n) return;
    let hi = n - 1;
    while (hi > lo && bits[hi] === sh[hi]) hi--;
    sh.set(bits.subarray(lo, hi + 1), lo);
    const s = per === 2 ? lo >> 1 : lo;
    const e = per === 2 ? hi >> 1 : hi;
    const bpe = r.arr.BYTES_PER_ELEMENT;
    (this.j.buf ??= []).push({ id: r.id, off: this.w.put(r.arr, s * bpe, (e - s + 1) * bpe), s, c: e - s + 1 });
  }

  // ── geometry ──
  private geoOf(g: THREE.BufferGeometry): GeoRec {
    let r = this.geos.get(g);
    if (r !== undefined) return r;
    r = { id: this.ids++, geo: g, names: [], attrs: [], index: null, bufs: [], d0: 0, d1: 0, ic: 0, bx: NaN, by: 0, bz: 0, br: 0, stamp: this.stamp, refs: 0 };
    this.geos.set(g, r);
    this.defGeo(r);
    this.report.geometries++;
    return r;
  }

  private defGeo(r: GeoRec): void {
    const g = r.geo as Any;
    for (const b of r.bufs) b.refs--;
    r.names.length = r.attrs.length = r.bufs.length = 0;
    const at: Record<string, AttrRef> = {};
    for (const name in g.attributes) {
      const a = g.attributes[name];
      r.names.push(name);
      r.attrs.push(a);
      if (a.isInterleavedBufferAttribute) {
        const b = this.bufOf(a.data, false);
        r.bufs.push(b);
        at[name] = { b: b.id, il: [a.itemSize, a.offset, a.normalized ? 1 : 0] };
      } else if (a.isBufferAttribute && a.array) {
        const b = this.bufOf(a, false);
        r.bufs.push(b);
        at[name] = { b: b.id };
      } else this.note('vertex attribute not recorded (' + name + ')');
    }
    r.index = g.index;
    let ix: number | null = null;
    if (g.index) {
      const b = this.bufOf(g.index, false);
      r.bufs.push(b);
      ix = b.id;
    }
    for (const b of r.bufs) b.refs++;
    const gr: number[] = [];
    for (const x of g.groups as { start: number; count: number; materialIndex?: number }[]) gr.push(x.start, Number.isFinite(x.count) ? x.count : -1, x.materialIndex ?? 0);
    r.d0 = g.drawRange.start;
    r.d1 = Number.isFinite(g.drawRange.count) ? g.drawRange.count : -1;
    const d: GeoDef = { id: r.id, at, ix, gr, dr: [r.d0, r.d1] };
    if (g.isInstancedBufferGeometry) {
      r.ic = Number.isFinite(g.instanceCount) ? g.instanceCount : -1;
      d.ic = r.ic;
    }
    const bs = g.boundingSphere;
    if (bs && Number.isFinite(bs.radius)) {
      r.bx = bs.center.x;
      r.by = bs.center.y;
      r.bz = bs.center.z;
      r.br = bs.radius;
      d.bs = [r.bx, r.by, r.bz, r.br];
    } else {
      r.bx = NaN;
      d.bs = null;
    }
    (this.j.geo ??= []).push(d);
  }

  private touchGeo(r: GeoRec): void {
    if (r.stamp === this.stamp) return;
    r.stamp = this.stamp;
    const g = r.geo as Any;
    const at = g.attributes;
    let same = g.index === r.index;
    for (let i = 0; same && i < r.names.length; i++) if (at[r.names[i]] !== r.attrs[i]) same = false;
    if (!same) {
      this.defGeo(r);
      return;
    }
    const bufs = r.bufs;
    for (let i = 0; i < bufs.length; i++) this.touchBuf(bufs[i]);
    let up: GeoDef | null = null;
    const d1 = Number.isFinite(g.drawRange.count) ? g.drawRange.count : -1;
    if (g.drawRange.start !== r.d0 || d1 !== r.d1) (up ??= { id: r.id }).dr = [(r.d0 = g.drawRange.start), (r.d1 = d1)];
    if (g.isInstancedBufferGeometry) {
      const ic = Number.isFinite(g.instanceCount) ? g.instanceCount : -1;
      if (ic !== r.ic) (up ??= { id: r.id }).ic = r.ic = ic;
    }
    const bs = g.boundingSphere;
    if (bs && Number.isFinite(bs.radius)) {
      if (bs.center.x !== r.bx || bs.center.y !== r.by || bs.center.z !== r.bz || bs.radius !== r.br) {
        r.bx = bs.center.x;
        r.by = bs.center.y;
        r.bz = bs.center.z;
        r.br = bs.radius;
        (up ??= { id: r.id }).bs = [r.bx, r.by, r.bz, r.br];
      }
    }
    if (up) (this.j.geo ??= []).push(up);
  }

  /** A geometry no recorded object uses any more (ribbons / trails rebuilt per frame): the player may free it. */
  private unrefGeo(r: GeoRec | null): void {
    if (!r || --r.refs > 0) return;
    this.geos.delete(r.geo);
    const free: number[] = [r.id];
    for (const b of r.bufs) {
      if (--b.refs > 0 || b.holder === null) continue;
      this.bufs.delete(b.holder);
      free.push(b.id);
    }
    (this.j.free ??= []).push(...free);
  }

  // ── textures ──
  private texId(t: Any): number {
    if (!t || t.isTexture !== true) return -1;
    let r = this.texs.get(t);
    if (r === undefined) {
      r = { id: 0, tex: t, version: t.version | 0, rt: false, shadow: null, read: this.tick, stamp: 0, tf: [] };
      this.texs.set(t, r);
      r.id = this.defTex(r, true) ? this.ids++ : -1;
      if (r.id > 0) {
        // (the id is given after the pixels were read: patch the def that defTex pushed)
        const list = this.j.tex!;
        list[list.length - 1].id = r.id;
        this.report.textures++;
      }
    }
    if (r.id > 0) this.touchTex(r);
    return r.id;
  }

  private texParams(t: Any): Record<string, unknown> {
    return {
      name: t.name || undefined, format: t.format, type: t.type, internalFormat: t.internalFormat ?? null, colorSpace: t.colorSpace, minFilter: t.minFilter, magFilter: t.magFilter,
      wrapS: t.wrapS, wrapT: t.wrapT, anisotropy: t.anisotropy, flipY: t.flipY, premultiplyAlpha: t.premultiplyAlpha, unpackAlignment: t.unpackAlignment,
      generateMipmaps: t.generateMipmaps, mapping: t.mapping, tf: this.texTf(t),
    };
  }

  private texTf(t: Any): number[] {
    return [t.offset.x, t.offset.y, t.repeat.x, t.repeat.y, t.rotation, t.center.x, t.center.y];
  }

  /** Write a texture's pixels (and, when `full`, its parameters). False = this kind of texture cannot be recorded. */
  private defTex(r: TexRec, full: boolean): boolean {
    const t = r.tex;
    const d: TexDef = { id: r.id, k: 'data', w: 0, h: 0, a: 'Uint8Array', off: 0, n: 0 };
    if (t.isCompressedTexture || t.isDepthTexture || t.isData3DTexture || t.isDataArrayTexture || t.isVideoTexture || t.isFramebufferTexture) {
      this.note(`texture not recorded (${t.isDepthTexture ? 'depth' : t.isVideoTexture ? 'video' : t.isFramebufferTexture ? 'framebuffer' : 'compressed / 3D'})`);
      return false;
    }
    const rt = t.renderTarget as Any | null;
    if (t.isCubeTexture && (t.isRenderTargetTexture === true || t.isPMREMTexture === true)) {
      // the environment map (a cube render target, one mip level per roughness): read back from the GPU, once
      if (!this.readCube(t, d)) {
        this.note('texture not recorded (a rendered cube map could not be read back)');
        return false;
      }
      if (full) d.p = { ...this.texParams(t), pmrem: t.isPMREMTexture === true };
    } else if (t.isCubeTexture) {
      const imgs = t.image as Any[];
      // (an empty cube is three's own placeholder)
      if (!Array.isArray(imgs) || imgs.length !== 6 || !imgs[0]) return false;
      d.k = 'cube';
      d.faces = [];
      for (const img of imgs) {
        const px = this.pixels(img?.isDataTexture ? img.image : img);
        if (!px) {
          this.note('texture not recorded (a cube face could not be read)');
          return false;
        }
        d.w = px.w;
        d.h = px.h;
        d.faces.push({ off: this.w.put(px.arr), n: px.arr.length, a: px.canvas ? 'Uint8ClampedArray' : arrName(px.arr), c: px.canvas ? 1 : 0 });
      }
      if (full) d.p = this.texParams(t);
    } else if (t.isRenderTargetTexture || rt) {
      const px = rt ? this.readTarget(rt, t) : null;
      if (!px || !rt) {
        this.note('render-target texture not recorded');
        return false;
      }
      r.rt = true;
      r.shadow = bitsOf(px).slice();
      d.w = rt.width;
      d.h = rt.height;
      d.a = arrName(px);
      d.n = px.length;
      d.off = this.w.put(px);
      if (full) {
        d.p = this.texParams(t);
        d.p.flipY = false;
        d.p.format = THREE.RGBAFormat;
        this.note('render-target texture: read back every 0.5 s of the take');
      }
    } else {
      const px = this.pixels(t.image);
      if (!px) {
        this.note('texture not recorded (image could not be read)');
        return false;
      }
      d.k = px.canvas ? 'canvas' : 'data';
      d.w = px.w;
      d.h = px.h;
      d.a = px.canvas ? 'Uint8ClampedArray' : arrName(px.arr);
      d.n = px.arr.length;
      d.off = this.w.put(px.arr);
      if (full) d.p = this.texParams(t);
    }
    if (full) r.tf = this.texTf(t);
    (this.j.tex ??= []).push(d);
    return true;
  }

  /** Every face and mip level of a cube map that lives on the GPU → d.faces (RGBA Float32, level by level). */
  private readCube(t: Any, d: TexDef): boolean {
    const r = this.ctx.engine.renderer;
    const gl = r.getContext() as WebGL2RenderingContext;
    const glTex = (r.properties.get(t) as Any).__webglTexture as WebGLTexture | undefined;
    const mips = Array.isArray(t.mipmaps) ? (t.mipmaps as { width: number }[]) : [];
    const size = (mips[0]?.width ?? t.image?.[0]?.width ?? 0) | 0;
    const levels = Math.max(1, mips.length);
    if (!glTex || !(size > 0) || size > 2048 || (t.type !== THREE.HalfFloatType && t.type !== THREE.FloatType && t.type !== THREE.UnsignedByteType)) return false;
    const byte = t.type === THREE.UnsignedByteType;
    const fb = gl.createFramebuffer();
    if (!fb) return false;
    const prev = r.getRenderTarget();
    const faces: NonNullable<TexDef['faces']> = [];
    let ok = true;
    try {
      r.state.bindFramebuffer(gl.FRAMEBUFFER, fb);
      for (let level = 0; level < levels && ok; level++) {
        const s = Math.max(1, size >> level);
        for (let face = 0; face < 6; face++) {
          gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_CUBE_MAP_POSITIVE_X + face, glTex, level);
          if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
            ok = false;
            break;
          }
          const px = new Float32Array(s * s * 4);
          if (byte) {
            const b = new Uint8Array(s * s * 4);
            gl.readPixels(0, 0, s, s, gl.RGBA, gl.UNSIGNED_BYTE, b);
            for (let i = 0; i < b.length; i++) px[i] = b[i] / 255;
          } else gl.readPixels(0, 0, s, s, gl.RGBA, gl.FLOAT, px);
          faces.push({ off: this.w.put(px), n: px.length, a: 'Float32Array', c: 0 });
        }
      }
      if (gl.getError() !== gl.NO_ERROR) ok = false;
    } catch {
      ok = false;
    } finally {
      r.state.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.deleteFramebuffer(fb);
      r.setRenderTarget(prev);
    }
    if (!ok) return false;
    d.k = 'cube';
    d.w = d.h = size;
    d.lv = levels;
    d.faces = faces;
    return true;
  }

  /** The pixels of a texture image: its own typed array, or RGBA8 read through a 2D canvas (canvas = true). */
  private pixels(img: Any): { arr: Arr; w: number; h: number; canvas: boolean } | null {
    if (!img) return null;
    if (img.data && ArrayBuffer.isView(img.data)) return { arr: img.data as Arr, w: img.width | 0, h: img.height | 0, canvas: false };
    const w = (img.videoWidth || img.naturalWidth || img.width) | 0, h = (img.videoHeight || img.naturalHeight || img.height) | 0;
    if (!(w > 0 && h > 0) || w > 8192 || h > 8192) return null;
    const c = (this.canvas ??= document.createElement('canvas'));
    if (c.width !== w || c.height !== h) {
      c.width = w;
      c.height = h;
      this.c2d = null;
    }
    const x = (this.c2d ??= c.getContext('2d', { willReadFrequently: true }));
    if (!x) return null;
    try {
      x.clearRect(0, 0, w, h);
      x.drawImage(img as CanvasImageSource, 0, 0, w, h);
      return { arr: x.getImageData(0, 0, w, h).data as unknown as Arr, w, h, canvas: true };
    } catch {
      return null;
    }
  }

  private readTarget(rt: Any, t: Any): Arr | null {
    if (rt.isWebGLCubeRenderTarget || rt.isWebGL3DRenderTarget || rt.isWebGLArrayRenderTarget) return null;
    const w = rt.width | 0, h = rt.height | 0;
    if (!(w > 0 && h > 0) || w > RT_MAX || h > RT_MAX) return null;
    const type = t.type;
    const px: Arr | null = type === THREE.UnsignedByteType ? new Uint8Array(w * h * 4) : type === THREE.HalfFloatType ? new Uint16Array(w * h * 4) : type === THREE.FloatType ? new Float32Array(w * h * 4) : null;
    if (!px) return null;
    const idx = Array.isArray(rt.textures) ? Math.max(0, rt.textures.indexOf(t)) : 0;
    const r = this.ctx.engine.renderer;
    const prev = r.getRenderTarget();
    try {
      (r.readRenderTargetPixels as (...a: unknown[]) => void).call(r, rt, 0, 0, w, h, px, undefined, idx);
    } catch {
      return null;
    } finally {
      r.setRenderTarget(prev);
    }
    return px;
  }

  private touchTex(r: TexRec): void {
    if (r.stamp === this.stamp) return;
    r.stamp = this.stamp;
    const t = r.tex;
    if (r.rt) {
      if (this.tick - r.read < RT_EVERY) return;
      r.read = this.tick;
      const rt = t.renderTarget as Any;
      const px = rt ? this.readTarget(rt, t) : null;
      if (!px) return;
      const bits = bitsOf(px);
      const sh = r.shadow;
      let same = !!sh && sh.length === bits.length;
      if (same) for (let i = 0; i < bits.length; i++) if (bits[i] !== sh![i]) {
        same = false;
        break;
      }
      if (same) return;
      r.shadow = bits.slice();
      (this.j.tex ??= []).push({ id: r.id, k: 'data', w: rt.width, h: rt.height, a: arrName(px), off: this.w.put(px), n: px.length });
      return;
    }
    const v = t.version | 0;
    if (v !== r.version) {
      r.version = v;
      this.defTex(r, false);
    }
    const tf = r.tf;
    if (tf.length === 7 && (t.offset.x !== tf[0] || t.offset.y !== tf[1] || t.repeat.x !== tf[2] || t.repeat.y !== tf[3] || t.rotation !== tf[4])) {
      r.tf = this.texTf(t);
      (this.j.tex ??= []).push({ id: r.id, k: 'data', w: 0, h: 0, a: '', off: -1, n: 0, p: { tf: r.tf } });
    }
  }

  // ── values ──
  private str(s: string): number {
    let id = this.strs.get(s);
    if (id === undefined) {
      id = this.ids++;
      this.strs.set(s, id);
      (this.j.str ??= []).push([id, s]);
    }
    return id;
  }

  private enc(v: unknown, depth = 0): Enc {
    if (v === null || v === undefined) return null;
    const t = typeof v;
    if (t === 'number') return Number.isFinite(v as number) ? (v as number) : { x: String(v) };
    if (t === 'boolean') return v as boolean;
    if (t === 'string') return (v as string).length > 160 ? { S: this.str(v as string) } : (v as string);
    if (t !== 'object') return null;
    const a = v as Any;
    if (a.isColor) return { c: [a.r, a.g, a.b] };
    if (a.isVector2) return { v: [a.x, a.y] };
    if (a.isVector3) return { v: [a.x, a.y, a.z] };
    if (a.isVector4 || a.isQuaternion) return { v: [a.x, a.y, a.z, a.w] };
    if (a.isMatrix4) return { m4: Array.from(a.elements as number[]) };
    if (a.isMatrix3) return { m3: Array.from(a.elements as number[]) };
    if (a.isEuler) return { e: [a.x, a.y, a.z] };
    if (a.isTexture) return { t: this.texId(a) };
    if (ArrayBuffer.isView(v)) {
      const arr = v as Arr;
      if (arr.length > 1024) return { a: arrName(arr), off: this.w.put(arr), n: arr.length };
      return { a: arrName(arr), d: Array.from(arr) };
    }
    if (depth > 3) return null;
    if (Array.isArray(v)) return { l: v.map((x) => this.enc(x, depth + 1)) };
    if (Object.getPrototypeOf(v) === Object.prototype) {
      const o: Record<string, Enc> = {};
      for (const k in a) o[k] = this.enc(a[k], depth + 1);
      return { o };
    }
    return null;
  }

  /** Numbers that change exactly when the value changes, for the cheap kinds (null = compare the encoded JSON). */
  private sig(v: unknown, out: number[]): boolean {
    out.length = 0;
    if (v === null || v === undefined) {
      out.push(0);
      return true;
    }
    const t = typeof v;
    if (t === 'number') {
      out.push(1, v as number);
      return true;
    }
    if (t === 'boolean') {
      out.push(2, v ? 1 : 0);
      return true;
    }
    if (t !== 'object') return false;
    const a = v as Any;
    if (a.isColor) out.push(3, a.r, a.g, a.b);
    else if (a.isVector2) out.push(4, a.x, a.y);
    else if (a.isVector3) out.push(5, a.x, a.y, a.z);
    else if (a.isVector4 || a.isQuaternion) out.push(6, a.x, a.y, a.z, a.w);
    else if (a.isMatrix4 || a.isMatrix3) {
      out.push(7);
      const e = a.elements as number[];
      for (let i = 0; i < e.length; i++) out.push(e[i]);
    } else if (a.isTexture) out.push(8, this.texId(a));
    else if (ArrayBuffer.isView(v) && (v as Arr).length <= 64) {
      out.push(9);
      const arr = v as Arr;
      for (let i = 0; i < arr.length; i++) out.push(arr[i]);
    } else return false;
    return true;
  }

  private readonly sigTmp: number[] = [];

  private cellOf(cell: Cell): CellRec {
    let r = this.cells.get(cell);
    if (r !== undefined) return r;
    r = { id: this.ids++, cell, stamp: this.stamp, sig: null, str: '', big: null, bound: 0 };
    this.cells.set(cell, r);
    const v = cell.value;
    const e = this.enc(v);
    if (this.sig(v, this.sigTmp)) r.sig = this.sigTmp.slice();
    else if (ArrayBuffer.isView(v)) r.big = bitsOf(v as Arr).slice();
    else r.str = JSON.stringify(e);
    (this.j.cell ??= []).push({ id: r.id, v: e } satisfies CellDef);
    this.bind(r, v);
    this.report.cells++;
    return r;
  }

  private touchCell(r: CellRec): void {
    if (r.stamp === this.stamp) return;
    r.stamp = this.stamp;
    const v = r.cell.value;
    const tmp = this.sigTmp;
    if (this.sig(v, tmp)) {
      const s = r.sig;
      if (s !== null && s.length === tmp.length) {
        let same = true;
        for (let i = 0; i < s.length; i++) if (s[i] !== tmp[i] && !(s[i] !== s[i] && tmp[i] !== tmp[i])) {
          same = false;
          break;
        }
        if (same) return;
        for (let i = 0; i < s.length; i++) s[i] = tmp[i];
      } else r.sig = tmp.slice();
      (this.j.cell ??= []).push({ id: r.id, v: this.enc(v) });
      if (r.bound === 0) this.bind(r, v);
      return;
    }
    if (ArrayBuffer.isView(v)) {
      // (compared before it is encoded: a long array is copied into the record only when it changed)
      const bits = bitsOf(v as Arr);
      const old = r.big;
      let same = r.sig === null && old !== null && old.length === bits.length;
      if (same) for (let i = 0; i < bits.length; i++) if (bits[i] !== old![i]) {
        same = false;
        break;
      }
      if (same) return;
      r.sig = null;
      r.big = bits.slice();
      (this.j.cell ??= []).push({ id: r.id, v: this.enc(v) });
      return;
    }
    const e = this.enc(v);
    const str = JSON.stringify(e);
    if (r.sig === null && r.big === null && str === r.str) return;
    r.sig = null;
    r.big = null;
    r.str = str;
    (this.j.cell ??= []).push({ id: r.id, v: e });
  }

  /** Does this cell carry the camera (its position, one of its matrices)? Then the player feeds it from its own camera. */
  private bind(r: CellRec, v: unknown): void {
    const a = v as Any;
    if (!a || typeof a !== 'object') return;
    let kind = 0;
    if (a.isVector3) {
      const p = this.camPos;
      if (Math.fround(a.x) === p[0] && Math.fround(a.y) === p[1] && Math.fround(a.z) === p[2] && (p[0] !== 0 || p[1] !== 0 || p[2] !== 0)) kind = CAM_POS;
    } else if (a.isMatrix4) {
      const e = a.elements as number[];
      for (let k = 0; k < 5 && kind === 0; k++) {
        const c = this.camMats[k].elements;
        let same = true;
        for (let i = 0; i < 16; i++) if (e[i] !== c[i]) {
          same = false;
          break;
        }
        if (same) kind = CAM_WORLD + k;
      }
      // (an identity matrix equals nothing useful)
      if (kind && e[0] === 1 && e[5] === 1 && e[10] === 1 && e[12] === 0 && e[13] === 0 && e[14] === 0 && e[1] === 0 && e[4] === 0) kind = 0;
    }
    if (!kind) return;
    r.bound = kind;
    (this.j.cb ??= []).push([r.id, kind]);
  }

  // ── materials ──
  private props(m: Any, texs: TexRec[] | null): Record<string, Enc> {
    const p: Record<string, Enc> = {};
    for (const key of Object.keys(m)) {
      if (SKIP_PROPS.has(key)) continue;
      // (three's type flags are own properties: the replay's material has its own)
      if (key.charCodeAt(0) === 105 && key.charCodeAt(1) === 115 && key.charCodeAt(2) >= 65 && key.charCodeAt(2) <= 90) continue;
      const v = m[key];
      if (v === undefined || typeof v === 'function') continue;
      const k = key.charCodeAt(0) === 95 ? key.slice(1) : key;
      if (v !== null && typeof v === 'object') {
        if (v.isTexture) {
          const id = this.texId(v);
          p[k] = { t: id };
          if (texs && id > 0) texs.push(this.texs.get(v)!);
        } else if (k === 'defines' || k === 'extensions') {
          try {
            p[k] = { j: JSON.parse(JSON.stringify(v)) as Enc };
          } catch {
            /* not plain data */
          }
        } else if (v.isColor || v.isVector2 || v.isVector3 || v.isVector4 || v.isEuler || v.isMatrix3) p[k] = this.enc(v);
        continue;
      }
      p[k] = this.enc(v);
    }
    return p;
  }

  private watch(m: Any, out: number[]): void {
    out.length = 0;
    out.push(
      m.opacity, m.visible ? 1 : 0, m.transparent ? 1 : 0, m.depthWrite ? 1 : 0, m.depthTest ? 1 : 0, m.side, m.blending, m.alphaTest ?? 0,
      m.color ? m.color.r : 0, m.color ? m.color.g : 0, m.color ? m.color.b : 0,
      m.emissive ? m.emissive.r : 0, m.emissive ? m.emissive.g : 0, m.emissive ? m.emissive.b : 0,
      m.emissiveIntensity ?? 0, m.roughness ?? 0, m.metalness ?? 0, m.envMapIntensity ?? 0, m.size ?? 0, m.wireframe ? 1 : 0, m.colorWrite ? 1 : 0, m.rotation ?? 0,
    );
  }

  private readonly watchTmp: number[] = [];

  private matOf(m: Any, o: Any): MatRec {
    let r = this.mats.get(m);
    if (r !== undefined) return r;
    r = { id: this.ids++, mat: m, stamp: this.stamp, version: m.version | 0, ps: '', watch: [], uni: null, names: [], cells: [], texs: [], hooked: false, tapped: null };
    this.mats.set(m, r);
    if (!m || m.isMaterial !== true) {
      this.note('material not recorded');
      (this.j.mat ??= []).push({ id: r.id, type: 'MeshBasicMaterial', p: {} });
      return r;
    }
    adoptHook(m);
    const d: MatDef = { id: r.id, type: typeOf(m) };
    const p = this.props(m, r.texs);
    d.p = p;
    r.ps = JSON.stringify(p);
    this.watch(m, r.watch);
    const shaderMat = m.isShaderMaterial === true;
    if (shaderMat && m.uniforms) {
      r.uni = m.uniforms as Record<string, Cell>;
      d.u = this.bindCells(r, null);
    }
    if (hasShaderHook(m)) {
      r.hooked = true;
      let tap = tappedShader(m);
      // never compiled yet: compile it the way a frame would · not a main-pass material of `o` (a custom depth
      // material, compiled only in the shadow pass): on a stand-in mesh
      const stand = (): void => {
        try {
          this.compile(new THREE.Mesh(o.geometry?.isBufferGeometry ? o.geometry : (this.standGeo ??= new THREE.BufferGeometry()), m as THREE.Material));
        } catch {
          /* below */
        }
      };
      if (!tap) {
        this.compile(o);
        tap = tappedShader(m);
      }
      if (!tap) {
        stand();
        tap = tappedShader(m);
      }
      if (!tap) {
        // compiled before the tap was in (a tape started in a page that was not opened for filming): once more, for the tap
        try {
          (this.ctx.engine.renderer as unknown as { properties: { remove(x: object): void } }).properties.remove(m);
          this.compile(o);
          if (!tappedShader(m)) stand();
        } catch {
          /* below */
        }
        tap = tappedShader(m);
      }
      if (tap) {
        r.tapped = tap;
        const lib = shaderMat ? null : (THREE.ShaderLib as Any)[LIB[d.type!] ?? '']?.uniforms ?? null;
        if (!shaderMat) r.uni = tap.uniforms as Record<string, Cell>;
        const x = shaderMat ? {} : this.bindCells(r, lib);
        let ck = '';
        try {
          ck = String(m.customProgramCacheKey());
        } catch {
          ck = '';
        }
        d.sh = { vs: this.str(tap.vertexShader), fs: this.str(tap.fragmentShader), x, ck: this.str(ck) };
        if (shaderMat) {
          // its hook may have added uniforms as well: they live in the same material.uniforms object or in the tapped one
          for (const name in tap.uniforms) if (!(name in (m.uniforms ?? {}))) x[name] = this.cellOf(tap.uniforms[name] as Cell).id;
        }
      } else this.note(`patched shader not captured (drawn unpatched): ${m.name || m.type}`);
    }
    (this.j.mat ??= []).push(d);
    this.report.materials++;
    return r;
  }

  /** Cells of r.uni (all of them, or only the ones a hook added on top of three's library uniforms). */
  private bindCells(r: MatRec, lib: Record<string, unknown> | null): Record<string, number> {
    const out: Record<string, number> = {};
    r.names.length = r.cells.length = 0;
    const u = r.uni;
    if (!u) return out;
    for (const name in u) {
      if (lib && name in lib) continue;
      const cell = u[name];
      if (!cell || typeof cell !== 'object' || !('value' in cell)) continue;
      const c = this.cellOf(cell);
      r.names.push(name);
      r.cells.push(c);
      out[name] = c.id;
    }
    return out;
  }

  /** Compile what `o` draws with, the way a frame would (the shader tap then knows its patched sources). */
  private compile(o: Any): void {
    const e = this.ctx.engine;
    const r = e.renderer;
    const prev = r.getRenderTarget();
    try {
      if (e.sceneTarget !== undefined) r.setRenderTarget(e.sceneTarget);
      r.compile(o as THREE.Object3D, e.camera, e.scene);
    } catch (err) {
      console.warn('[scenetape] compile', err);
    } finally {
      r.setRenderTarget(prev);
    }
  }

  private touchMat(r: MatRec, o: Any): void {
    if (r.stamp === this.stamp) return;
    r.stamp = this.stamp;
    const m = r.mat;
    if (!m || m.isMaterial !== true) return;
    let up: MatDef | null = null;
    if ((m.version | 0) !== r.version) {
      r.version = m.version | 0;
      r.texs.length = 0;
      const p = this.props(m, r.texs);
      const s = JSON.stringify(p);
      if (s !== r.ps) {
        r.ps = s;
        up = { id: r.id, p };
        (up as Any).nu = 1;
        this.watch(m, r.watch);
      }
    }
    if (up === null) {
      const w = this.watchTmp;
      this.watch(m, w);
      const old = r.watch;
      let same = true;
      for (let i = 0; i < w.length; i++) if (w[i] !== old[i]) {
        same = false;
        break;
      }
      if (!same) {
        for (let i = 0; i < w.length; i++) old[i] = w[i];
        const p: Record<string, Enc> = {
          opacity: m.opacity, visible: m.visible, transparent: m.transparent, depthWrite: m.depthWrite, depthTest: m.depthTest, side: m.side, blending: m.blending, colorWrite: m.colorWrite,
        };
        if (m.alphaTest !== undefined) p.alphaTest = m.alphaTest;
        if (m.color?.isColor) p.color = this.enc(m.color);
        if (m.emissive?.isColor) p.emissive = this.enc(m.emissive);
        for (const k of ['emissiveIntensity', 'roughness', 'metalness', 'envMapIntensity', 'size', 'wireframe', 'rotation']) if (m[k] !== undefined) p[k] = m[k] as Enc;
        up = { id: r.id, p };
      }
    }
    // a hooked material that compiled again has a new uniforms object
    if (r.hooked && m.isShaderMaterial !== true) {
      const tap = tappedShader(m);
      if (tap && tap !== r.tapped) {
        r.tapped = tap;
        r.uni = tap.uniforms as Record<string, Cell>;
        const lib = (THREE.ShaderLib as Any)[LIB[String(m.type)] ?? '']?.uniforms ?? null;
        (up ??= { id: r.id }).u = this.bindCells(r, lib);
      }
    }
    const u = r.uni;
    if (u) {
      const names = r.names, cells = r.cells;
      for (let i = 0; i < names.length; i++) {
        let c = cells[i];
        const live = u[names[i]];
        if (live !== c.cell && live && typeof live === 'object') {
          c = cells[i] = this.cellOf(live);
          ((up ??= { id: r.id }).u ??= {})[names[i]] = c.id;
        }
        this.touchCell(c);
      }
    }
    const tx = r.texs;
    for (let i = 0; i < tx.length; i++) this.touchTex(tx[i]);
    if (up) (this.j.mat ??= []).push(up);
    void o;
  }

  // ── lights, scene, cameras ──
  private seeLight(l: Any): void {
    let r = this.lights.get(l);
    if (r === undefined) {
      r = { id: this.ids++, l, stamp: 0, s: new Float64Array(LIGHT_N).fill(NaN), known: false };
      this.lights.set(l, r);
      this.lightList.push(r);
      this.report.lights++;
    }
    r.stamp = this.stamp;
  }

  private lightsTick(): void {
    const s = _ls;
    for (const r of this.lightList) {
      const l = r.l;
      s.fill(0);
      s[0] = r.stamp === this.stamp ? 1 : 0;
      if (s[0] === 1 || !r.known) {
        const c = l.color as THREE.Color;
        s[1] = c.r;
        s[2] = c.g;
        s[3] = c.b;
        s[4] = l.intensity;
        const e = l.matrixWorld.elements as number[];
        s[5] = e[12];
        s[6] = e[13];
        s[7] = e[14];
        if (l.target) {
          const te = l.target.matrixWorld.elements as number[];
          s[8] = te[12];
          s[9] = te[13];
          s[10] = te[14];
        }
        s[11] = l.distance ?? 0;
        s[12] = l.decay ?? 0;
        s[13] = l.angle ?? 0;
        s[14] = l.penumbra ?? 0;
        if (l.groundColor) {
          s[15] = l.groundColor.r;
          s[16] = l.groundColor.g;
          s[17] = l.groundColor.b;
        }
        s[18] = l.castShadow ? 1 : 0;
        const sh = l.shadow;
        if (sh) {
          s[19] = sh.bias;
          s[20] = sh.normalBias;
          s[21] = sh.radius;
          s[22] = sh.mapSize.x;
          s[23] = sh.mapSize.y;
          const sc = sh.camera;
          s[24] = sc.left ?? 0;
          s[25] = sc.right ?? 0;
          s[26] = sc.top ?? 0;
          s[27] = sc.bottom ?? 0;
          s[28] = sc.near;
          s[29] = sc.far;
          s[30] = sh.intensity ?? 1;
          s[31] = sh.blurSamples ?? 8;
        }
      } else {
        // hidden: only its "off" is news
        for (let i = 1; i < LIGHT_N; i++) s[i] = r.s[i];
      }
      let same = r.known;
      for (let i = 0; same && i < LIGHT_N; i++) if (s[i] !== r.s[i]) same = false;
      if (same) continue;
      r.s.set(s);
      const d: LightDef = { id: r.id, s: Array.from(s) };
      if (!r.known) {
        r.known = true;
        d.k = l.isDirectionalLight ? 'dir' : l.isHemisphereLight ? 'hemi' : l.isPointLight ? 'point' : l.isSpotLight ? 'spot' : l.isAmbientLight ? 'amb' : 'other';
        if (d.k === 'other') this.note(`light not recorded (${l.type})`);
      }
      (this.j.li ??= []).push(d);
    }
  }

  private sceneTick(): void {
    const e = this.ctx.engine;
    const sc = e.scene as Any;
    const r = e.renderer;
    const f = sc.fog as Any;
    const bg = sc.background as Any;
    const post = e.post as Any;
    const bloom = post?.bloom;
    r.getClearColor(_col);
    const s: Record<string, Enc> = {
      fog: f ? (f.isFogExp2 ? { l: [2, f.color.r, f.color.g, f.color.b, f.density] } : { l: [1, f.color.r, f.color.g, f.color.b, f.near, f.far] }) : null,
      bg: bg ? (bg.isColor ? { c: [bg.r, bg.g, bg.b] } : bg.isTexture ? { t: this.texId(bg) } : null) : null,
      env: sc.environment ? { t: this.texId(sc.environment) } : null,
      envI: sc.environmentIntensity ?? 1,
      bgI: sc.backgroundIntensity ?? 1,
      bgB: sc.backgroundBlurriness ?? 0,
      exp: r.toneMappingExposure,
      tm: r.toneMapping,
      sm: r.shadowMap.enabled ? 1 : 0,
      smt: r.shadowMap.type,
      cc: { c: [_col.r, _col.g, _col.b] },
      bloom: bloom && typeof bloom.strength === 'number' ? { l: [bloom.strength, bloom.radius, bloom.threshold, bloom.enabled === false ? 0 : 1] } : null,
    };
    const str = JSON.stringify(s);
    if (str === this.sceneStr) return;
    this.sceneStr = str;
    this.j.sc = s;
  }

  private camerasTick(): void {
    const { ctx } = this;
    const cam = ctx.engine.camera;
    cam.matrixWorld.decompose(_v3, _q, _s3);
    this.j.cam = [_v3.x, _v3.y, _v3.z, _q.x, _q.y, _q.z, _q.w, cam.fov, cam.near, cam.far];
    const extra = ctx.features.multicam?.poses?.();
    if (extra) {
      let any = false;
      for (const k in extra) {
        any = true;
        break;
      }
      if (any) this.j.cams = extra;
    }
    try {
      const h = ctx.control.handoff();
      this.j.sub = [h.position.x, h.position.y, h.position.z, h.velocity.x, h.velocity.y, h.velocity.z, h.yaw];
      this.subjectFrame(h.position, h.yaw, h.pitch);
    } catch {
      /* nothing is controlled right now */
    }
    this.j.org = [ctx.origin.offset.x, ctx.origin.offset.z];
    this.heatTick();
    this.pipTick();
  }

  /**
   * FR-0031-b · the body of what the player controls (position + full orientation) and where a cockpit / wing camera
   * sits on it, so a replay can mount cameras the take never had. Aircraft give their own eye and wing camera; a car
   * gets a hood eye and a rear-quarter fender camera; anything else an eye-level and an over-the-shoulder one.
   */
  private subjectFrame(pos: THREE.Vector3, yaw: number, pitch: number): void {
    const { ctx } = this;
    const c = CONFIG.camera;
    const mode = ctx.game.mode;
    let obj: THREE.Object3D | null = null;
    // eye x y z · wing x y z · wing target x y z · eye lens · wing lens
    let mt: number[];
    const t = mode === 'plane' ? ctx.planes?.cameraTarget ?? null : null;
    if (t?.object && t.kind !== 'wreck') {
      obj = t.object;
      const size = Math.max(6, t.size);
      const e = t.cockpitEye, w = t.wingCam;
      mt = [
        e ? e.x : 0, e ? e.y : size * 0.08, e ? e.z : size * 0.3,
        w ? w.position.x : size * 0.3, w ? w.position.y : size * 0.06, w ? w.position.z : -size * 0.05,
        w ? w.target.x : size * 0.12, w ? w.target.y : 0, w ? w.target.z : size * 2,
        c.planeCockpitFov, c.planeWingFov,
      ];
    } else if (mode === 'car' && !ctx.walker?.active && ctx.vehicle?.object) {
      obj = ctx.vehicle.object;
      mt = [0, 1.05, 1.0, 1.25, 0.6, -1.5, 0.55, 0.7, 20, c.hoodFov, 55];
    } else mt = [0, 1.6, 0.3, 0.9, 1.75, -2.2, 0, 1.2, 10, 70, 55];
    if (obj) {
      obj.updateWorldMatrix(true, false);
      obj.matrixWorld.decompose(_v3, _q, _s3);
    } else {
      _v3.copy(pos);
      _q.setFromEuler(_eu.set(-(pitch || 0), yaw || 0, 0, 'YXZ'));
    }
    if (!Number.isFinite(_v3.x + _v3.y + _v3.z + _q.x + _q.y + _q.z + _q.w)) return;
    this.j.sf = [r4(_v3.x), r4(_v3.y), r4(_v3.z), r6(_q.x), r6(_q.y), r6(_q.z), r6(_q.w)];
    for (let i = 0; i < mt.length; i++) mt[i] = r4(mt[i]);
    const str = mt.join(',');
    if (str !== this.mountStr) {
      this.mountStr = str;
      this.j.mt = mt;
    }
  }

  /** FR-0031-b · the hot air over blasts as the world has it (fx/blast/HeatHaze): a replay projects it for its own cameras. */
  private heatTick(): void {
    const n = HEAT_WORLD.n;
    if (n > 0 || HEAT_WORLD.chroma > 0.002) {
      const out: number[] = [r4(HEAT_WORLD.chroma), r4(HEAT_WORLD.time)];
      const src = HEAT_WORLD.src;
      for (let i = 0; i < n * 5; i++) out.push(r4(src[i]));
      this.j.heat = out;
      this.heatOn = true;
    } else if (this.heatOn) {
      this.heatOn = false;
      this.j.heat = [0, r4(HEAT_WORLD.time)];
    }
  }

  /** FR-0031-b · the picture-in-picture views of this tick (the live feeds' inset, the wall): camera, place, look. */
  private pipTick(): void {
    const pr = LIVE_PIP.r;
    const n = pr ? pr.count : 0;
    if (!pr || n <= 0) {
      if (this.pipOn) {
        this.pipOn = false;
        this.j.pip = [];
      }
      return;
    }
    this.ctx.engine.renderer.getSize(_sz);
    const sw = Math.max(1, _sz.x), sh = Math.max(1, _sz.y);
    const list: PipDef[] = [];
    for (let i = 0; i < n; i++) {
      const v = pr.views[i];
      if (!v) continue;
      const p = v.cam.position, q = v.cam.quaternion;
      if (!Number.isFinite(p.x + p.y + p.z + q.w + v.cam.fov)) continue;
      list.push({
        s: v.slot === 'main' ? -1 : v.slot,
        c: [r4(p.x), r4(p.y), r4(p.z), r6(q.x), r6(q.y), r6(q.z), r6(q.w), r4(v.cam.fov)],
        r: [r6(v.rect.x / sw), r6(v.rect.y / sh), r6(v.rect.w / sw), r6(v.rect.h / sh)],
        v: [r4(v.weak), r4(v.alpha), r4(v.look), r6(v.radius / sh), r6(v.border / sh), r4(v.flash), Math.round(v.far), r4(v.scale)],
        k: [r4(v.color.r), r4(v.color.g), r4(v.color.b)],
        f: v.refresh ? 1 : 0,
      });
    }
    this.pipOn = true;
    this.j.pip = list;
  }
}
