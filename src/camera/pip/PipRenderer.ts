import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { reportError } from '../../core/debugOverlay';
import { cameraFollowers, FOLLOW_BY_NAME, HIDE_BY_NAME } from './followers';

/**
 * T2-N02 · Picture-in-picture renderer. Second cameras rendered AFTER the main frame (whatever drew it: env's bloom
 * chain, the plain path, G15's grade), straight into the default framebuffer: each live view renders the scene into
 * its own small render target (sub-viewport, at its cadence: the last image stays between refreshes), then ONE
 * composite quad per view draws it into a scissored rectangle with the broadcast look (rounded border, scanlines,
 * vignette, SIGNAL WEAK noise, tone mapping + sRGB). No readback, no extra canvas, no shadow-map re-render
 * (`shadowMap.autoUpdate` off during the passes: the sun's map is reused). The Multicam wall's top-left quadrant is
 * the main frame itself: copied once into a FramebufferTexture and drawn scaled.
 * Installed as an instance patch of `engine.render` (like photomode/Grade.ts), removed on dispose.
 */

/** One rectangle on the screen. CSS px, origin top-left. */
export interface PipRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface PipView {
  /** Render-target slot (0 = the inset / BREAKING, 1–3 = wall quadrants). 'main' = the main frame copy. */
  slot: number | 'main';
  cam: THREE.PerspectiveCamera;
  rect: PipRect;
  /** Render the scene this frame (cadence decided by the owner); false = show the last image. */
  refresh: boolean;
  /** 0..1 SIGNAL WEAK noise. */
  weak: number;
  /** 0..1 opacity of the whole view. */
  alpha: number;
  /** 0..1 scanlines + vignette (BREAKING full screen eases it out). */
  look: number;
  /** Corner radius / border width (CSS px). */
  radius: number;
  border: number;
  /** Border colour (linear RGB 0..1) and a 0..1 white flash over the picture. */
  color: THREE.Color;
  flash: number;
  /** Camera far plane for this pass (m). */
  far: number;
  /** Render scale (× device pixel ratio). */
  scale: number;
  /** The image in this slot is valid (rendered at least once since it was (re)started). */
  ready?: boolean;
}

const VERT = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}
`;

const FRAG = /* glsl */ `
uniform sampler2D tMap;
uniform vec4 uUv;        // xy scale, zw offset of the valid sub-rectangle
uniform vec2 uSize;      // view size (px)
uniform float uRadius;
uniform float uBorder;
uniform vec3 uColor;
uniform float uTime;
uniform float uWeak;
uniform float uLook;
uniform float uAlpha;
uniform float uFlash;
varying vec2 vUv;

float hash(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }

void main() {
  vec2 p = vUv * uSize;
  vec2 hs = uSize * 0.5;
  vec2 q = abs(p - hs) - (hs - vec2(uRadius));
  float sd = length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - uRadius;
  float inside = 1.0 - smoothstep(-0.75, 0.75, sd);
  if (inside <= 0.0) discard;
  vec2 uv = vUv;
  // weak signal: horizontal tearing bands
  float band = step(0.82, hash(vec2(floor(p.y / 6.0), floor(uTime * 14.0))));
  uv.x += uWeak * band * (hash(vec2(floor(uTime * 23.0), floor(p.y))) - 0.5) * 0.05;
  vec3 col = texture2D(tMap, uv * uUv.xy + uUv.zw).rgb;
  #ifndef SCREEN_SRC
  // tone mapping + output colour space (the render target holds linear HDR)
  gl_FragColor = vec4(col, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
  col = gl_FragColor.rgb;
  #endif
  // broadcast grade: a touch of contrast + cool shadows, scanlines, vignette
  float l = dot(col, vec3(0.299, 0.587, 0.114));
  col = mix(col, (col - 0.5) * 1.06 + 0.5 + vec3(-0.01, 0.0, 0.015), uLook);
  col *= 1.0 - uLook * 0.07 * (0.5 + 0.5 * sin(p.y * 3.14159 * 0.5));
  vec2 c = vUv - 0.5;
  col *= 1.0 - uLook * 0.55 * smoothstep(0.25, 0.75, length(c * vec2(uSize.x / uSize.y, 1.0) * 0.8));
  // weak signal: desaturate + snow
  float n = hash(floor(p) + fract(uTime * 7.31) * 97.0);
  col = mix(col, vec3(l) * 0.8 + n * 0.35, uWeak * 0.55);
  col = mix(col, vec3(1.0), uFlash);
  // rounded border
  float ring = smoothstep(-uBorder - 0.75, -uBorder + 0.75, sd);
  col = mix(col, uColor, ring * step(0.01, uBorder));
  gl_FragColor = vec4(clamp(col, 0.0, 1.0), uAlpha * inside);
}
`;

const _size = new THREE.Vector2();
const _savedVp = new THREE.Vector4();
const _savedSc = new THREE.Vector4();
const _fbPos = new THREE.Vector2(0, 0);
const _base = new THREE.Vector3();

/**
 * FR-0031-b · the installed renderer (the live feeds' own), for the replay tape: it records `views` per tick, and while
 * a tape plays in the live game it draws the recorded views through `over` instead of the live ones.
 */
export const LIVE_PIP: { r: PipRenderer | null } = { r: null };

export class PipRenderer {
  private readonly rts: (THREE.WebGLRenderTarget | null)[] = [null, null, null, null];
  private readonly screenLike = [false, false, false, false];
  private readonly matRt: THREE.ShaderMaterial;
  private readonly matScreen: THREE.ShaderMaterial;
  private readonly geo: THREE.BufferGeometry;
  private readonly quad: THREE.Mesh;
  private readonly quadScene = new THREE.Scene();
  private readonly orthoCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  private fbTex: THREE.FramebufferTexture | null = null;
  private origRender: ((dt?: number) => void) | null = null;
  private patched: ((dt?: number) => void) | null = null;
  /** Filled by the owner each frame (views.length = n live ones). */
  readonly views: PipView[] = [];
  count = 0;
  /** Called right before the passes (the owner updates its cameras' matrices / rects). */
  before: (() => void) | null = null;
  /** FR-0031-b: set while a replay tape plays in the live game: called after the main frame INSTEAD of the live views. */
  over: (() => void) | null = null;
  private time = 0;
  private perfId = -1;
  private readonly followPos: THREE.Vector3[] = [];
  private readonly followObj: (THREE.Object3D | null)[] = [];
  private readonly hideObj: (THREE.Object3D | null)[] = [];
  private namesFoundAt = -1e9;
  private failed = false;

  constructor(private readonly ctx: GameContext) {
    const uniforms = () => ({
      tMap: { value: null as THREE.Texture | null },
      uUv: { value: new THREE.Vector4(1, 1, 0, 0) },
      uSize: { value: new THREE.Vector2(1, 1) },
      uRadius: { value: 12 },
      uBorder: { value: 2 },
      uColor: { value: new THREE.Color(1, 1, 1) },
      uTime: { value: 0 },
      uWeak: { value: 0 },
      uLook: { value: 1 },
      uAlpha: { value: 1 },
      uFlash: { value: 0 },
    });
    const base = { vertexShader: VERT, fragmentShader: FRAG, depthTest: false, depthWrite: false, transparent: true };
    this.matRt = new THREE.ShaderMaterial({ name: 'livefeeds.pip', uniforms: uniforms(), ...base, toneMapped: true });
    this.matScreen = new THREE.ShaderMaterial({ name: 'livefeeds.pip.screen', uniforms: uniforms(), defines: { SCREEN_SRC: 1 }, ...base, toneMapped: false });
    this.geo = new THREE.BufferGeometry();
    this.geo.setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3));
    this.geo.setAttribute('uv', new THREE.Float32BufferAttribute([0, 0, 2, 0, 0, 2], 2));
    this.quad = new THREE.Mesh(this.geo, this.matRt);
    this.quad.frustumCulled = false;
    this.quadScene.add(this.quad);
    for (let i = 0; i < FOLLOW_BY_NAME.length; i++) {
      this.followPos.push(new THREE.Vector3());
      this.followObj.push(null);
    }
    for (let i = 0; i < HIDE_BY_NAME.length; i++) this.hideObj.push(null);
  }

  install(): void {
    if (this.patched) return;
    const engine = this.ctx.engine;
    const orig = engine.render;
    this.origRender = orig;
    const fn = (dt?: number) => {
      orig.call(engine, dt);
      if (this.over !== null) this.over();
      else if (this.count > 0 && !this.failed) this.after(null, 0);
    };
    this.patched = fn;
    LIVE_PIP.r = this;
    (engine as unknown as { render: (dt?: number) => void }).render = fn;
    try {
      this.perfId = this.ctx.perf?.id('livefeeds.pass') ?? -1;
    } catch {
      this.perfId = -1;
    }
  }

  /** Compile both composite programs behind the loading bar. */
  warm(): void {
    const r = this.ctx.engine.renderer;
    const prev = r.getRenderTarget();
    try {
      r.setRenderTarget(null);
      this.quad.material = this.matRt;
      r.compile(this.quadScene, this.orthoCam);
      this.quad.material = this.matScreen;
      r.compile(this.quadScene, this.orthoCam);
    } catch (err) {
      reportError('[livefeeds] warm failed', err);
    }
    r.setRenderTarget(prev);
  }

  /**
   * The render target of a slot, (re)allocated for the screen size: slot 0 full screen (BREAKING), others half.
   * Shader programs are keyed on tone mapping + output colour space, which three picks from the CURRENT render
   * target: the inset must render with the SAME variants as the main frame or every material in view compiles again
   * on the first feed (a 100+ ms hitch). Main frame into the bloom chain's target (High) → a plain linear HDR target
   * (composite tone-maps). Main frame straight to the screen (Medium / Low / phones) → a "screen-like" target:
   * `isXRRenderTarget` makes three tone-map + sRGB-encode exactly as for the canvas; RGBA8 storage keeps the encoded
   * bytes raw (the composite then copies them as they are).
   */
  private rtFor(slot: number, scale: number): THREE.WebGLRenderTarget {
    const screenLike = !this.ctx.engine.sceneTarget;
    const r = this.ctx.engine.renderer;
    r.getSize(_size);
    const pr = r.getPixelRatio();
    const k = slot === 0 ? 1 : 0.5;
    const w = Math.max(16, Math.min(2048, Math.ceil(_size.x * pr * scale * k)));
    const h = Math.max(16, Math.min(2048, Math.ceil(_size.y * pr * scale * k)));
    let rt = this.rts[slot];
    if (rt && this.screenLike[slot] !== screenLike) {
      rt.dispose();
      rt = null;
    }
    if (!rt) {
      if (screenLike) {
        rt = new THREE.WebGLRenderTarget(w, h, { type: THREE.UnsignedByteType, depthBuffer: true, colorSpace: THREE.SRGBColorSpace, internalFormat: 'RGBA8' });
        (rt as unknown as { isXRRenderTarget: boolean }).isXRRenderTarget = true;
      } else rt = new THREE.WebGLRenderTarget(w, h, { type: THREE.HalfFloatType, depthBuffer: true });
      rt.texture.name = `livefeeds.rt${slot}`;
      rt.texture.generateMipmaps = false;
      this.rts[slot] = rt;
      this.screenLike[slot] = screenLike;
    } else if (rt.width < w || rt.height < h) rt.setSize(Math.max(w, rt.width), Math.max(h, rt.height));
    return rt;
  }

  /** Allocate a slot ahead of time (a one-off cost when a mode starts, never mid-pass). */
  prepare(slot: number, scale: number): void {
    this.rtFor(slot, scale);
  }

  /** Free the wall's targets when it closes. */
  release(slot: number): void {
    const rt = this.rts[slot];
    if (rt) rt.dispose();
    this.rts[slot] = null;
  }

  /**
   * FR-0031-b · draw `views` over the frame that was just rendered, for a replay tape (a renderer of its own, never
   * installed): the same passes and composites as the live ones, without what belongs to the live game (camera
   * followers, the streaming hold). `place(cam)` is called before each scene pass with that view's camera, then once
   * with null when the passes are over (put the main camera's things back). `time` = the tape's clock (signal noise).
   */
  drawOver(place: (cam: THREE.PerspectiveCamera | null) => void, time: number): boolean {
    if (this.count <= 0 || this.failed) return false;
    this.after(place, time);
    return !this.failed;
  }

  private after(place: ((cam: THREE.PerspectiveCamera | null) => void) | null, clock: number): void {
    const ctx = this.ctx;
    const r = ctx.engine.renderer;
    const perf = ctx.perf;
    if (this.perfId >= 0) perf.begin(this.perfId);
    const prevTarget = r.getRenderTarget();
    const prevAuto = r.autoClear;
    const prevShadow = r.shadowMap.autoUpdate;
    const prevScissor = r.getScissorTest();
    r.getViewport(_savedVp);
    r.getScissor(_savedSc);
    try {
      if (place === null) {
        this.before?.();
        this.time += ctx.engine.realDt;
      } else this.time = clock;
      r.getSize(_size);
      const sw = _size.x;
      const sh = _size.y;
      // 1 · scene passes into the render targets (only the views due this frame)
      // ASK-T1-mxrd93ev: no scene pass while a warp / fade covers the screen, the teleport is busy or an arrival
      // streams (ctx.streaming.quiet): every new chunk's first draw in a feed was up to 783 ms of hitch frames right
      // after the anchor. The insets keep their last image (refresh stays set: they catch up once it is calm).
      const hold = place === null && (ctx.tasks.covered() || !!ctx.streaming?.quiet || !!ctx.features.teleport?.busy);
      let anyPass = false;
      for (let i = 0; i < this.count; i++) {
        const v = this.views[i];
        if (hold || v.slot === 'main' || !v.refresh) continue;
        if (!anyPass) {
          anyPass = true;
          r.shadowMap.autoUpdate = false;
          if (place === null) this.findNamed();
        }
        this.pass(v, v.slot, place);
      }
      if (anyPass) {
        if (place === null) this.restoreFollowers();
        else place(null);
        r.shadowMap.autoUpdate = prevShadow;
      }
      // 2 · the main frame copy (wall top-left): read the screen BEFORE any composite draws over it
      for (let i = 0; i < this.count; i++) {
        const v = this.views[i];
        if (v.slot === 'main') {
          this.copyScreen();
          break;
        }
      }
      // 3 · composites into the default framebuffer
      r.setRenderTarget(null);
      r.autoClear = false;
      r.setScissorTest(true);
      for (let i = 0; i < this.count; i++) this.composite(this.views[i], sw, sh);
    } catch (err) {
      this.failed = true;
      reportError('[livefeeds] PiP pass failed (feeds off until reload)', err);
    } finally {
      r.setRenderTarget(prevTarget);
      r.autoClear = prevAuto;
      r.shadowMap.autoUpdate = prevShadow;
      r.setScissorTest(prevScissor);
      r.setViewport(_savedVp);
      r.setScissor(_savedSc);
      if (this.perfId >= 0) perf.end(this.perfId);
    }
  }

  /** Find the env meshes that follow the main camera (by name, at most every 5 s: they are created once). */
  private findNamed(): void {
    const now = this.time;
    const stale = now - this.namesFoundAt > 5;
    const scene = this.ctx.engine.scene;
    if (stale) {
      this.namesFoundAt = now;
      for (let i = 0; i < FOLLOW_BY_NAME.length; i++) this.followObj[i] = scene.getObjectByName(FOLLOW_BY_NAME[i].name) ?? null;
      for (let i = 0; i < HIDE_BY_NAME.length; i++) this.hideObj[i] = scene.getObjectByName(HIDE_BY_NAME[i]) ?? null;
    }
    for (let i = 0; i < this.followObj.length; i++) {
      const o = this.followObj[i];
      if (o) this.followPos[i].copy(o.position);
    }
  }

  private placeFollowers(cam: THREE.Camera): void {
    const main = this.ctx.engine.camera;
    for (let i = 0; i < this.followObj.length; i++) {
      const o = this.followObj[i];
      if (!o) continue;
      const s = FOLLOW_BY_NAME[i].snap;
      const b = this.followPos[i];
      _base.set(b.x + Math.round((cam.position.x - main.position.x) / s) * s, b.y, b.z + Math.round((cam.position.z - main.position.z) / s) * s);
      o.position.copy(_base);
      o.updateMatrix();
      o.updateMatrixWorld();
    }
    const fl = cameraFollowers();
    for (let i = 0; i < fl.length; i++) fl[i].apply(cam);
  }

  private restoreFollowers(): void {
    for (let i = 0; i < this.followObj.length; i++) {
      const o = this.followObj[i];
      if (!o) continue;
      o.position.copy(this.followPos[i]);
      o.updateMatrix();
      o.updateMatrixWorld();
    }
    const fl = cameraFollowers();
    const main = this.ctx.engine.camera;
    for (let i = 0; i < fl.length; i++) fl[i].apply(main);
  }

  private pass(v: PipView, slot: number, place: ((cam: THREE.PerspectiveCamera | null) => void) | null): void {
    const ctx = this.ctx;
    const r = ctx.engine.renderer;
    const rt = this.rtFor(slot, v.scale);
    const pr = r.getPixelRatio();
    const vw = Math.max(8, Math.min(rt.width, Math.round(v.rect.w * pr * v.scale)));
    const vh = Math.max(8, Math.min(rt.height, Math.round(v.rect.h * pr * v.scale)));
    const cam = v.cam;
    const main = ctx.engine.camera;
    cam.near = main.near;
    cam.far = v.far;
    cam.aspect = v.rect.w / Math.max(1, v.rect.h);
    cam.layers.mask = main.layers.mask;
    cam.updateProjectionMatrix();
    cam.updateMatrixWorld();
    if (place === null) this.placeFollowers(cam);
    else place(cam);
    const hidden = this.hideObj;
    for (let i = 0; i < hidden.length; i++) {
      const o = hidden[i];
      // only what we hide is shown again (something its owner hid stays hidden)
      this.hidNow[i] = !!o && o.visible;
      if (this.hidNow[i]) o!.visible = false;
    }
    rt.viewport.set(0, 0, vw, vh);
    rt.scissor.set(0, 0, vw, vh);
    rt.scissorTest = true;
    r.setRenderTarget(rt);
    r.autoClear = true;
    r.clear();
    r.render(ctx.engine.scene, cam);
    for (let i = 0; i < hidden.length; i++) if (this.hidNow[i]) hidden[i]!.visible = true;
    v.ready = true;
    // the view samples only the rendered sub-rectangle
    this.uvs[slot].set(vw / rt.width, vh / rt.height, 0, 0);
  }

  /** Per-slot sub-rectangle (scale.xy, offset.zw) of the last pass. */
  private readonly uvs = [new THREE.Vector4(1, 1, 0, 0), new THREE.Vector4(1, 1, 0, 0), new THREE.Vector4(1, 1, 0, 0), new THREE.Vector4(1, 1, 0, 0)];
  private readonly hidNow: boolean[] = [];

  private copyScreen(): void {
    const r = this.ctx.engine.renderer;
    r.setRenderTarget(null);
    const gl = r.getContext();
    const w = gl.drawingBufferWidth;
    const h = gl.drawingBufferHeight;
    if (!this.fbTex || this.fbTex.image.width !== w || this.fbTex.image.height !== h) {
      this.fbTex?.dispose();
      this.fbTex = new THREE.FramebufferTexture(w, h);
      this.fbTex.name = 'livefeeds.main';
    }
    r.copyFramebufferToTexture(this.fbTex, _fbPos);
  }

  private composite(v: PipView, sw: number, sh: number): void {
    if (v.alpha <= 0.002) return;
    const r = this.ctx.engine.renderer;
    let tex: THREE.Texture | null = null;
    let mat = this.matRt;
    let uv: THREE.Vector4 | null = null;
    if (v.slot === 'main') {
      tex = this.fbTex;
      mat = this.matScreen;
    } else {
      const rt = this.rts[v.slot];
      if (!rt || !v.ready) return;
      tex = rt.texture;
      uv = this.uvs[v.slot];
      if (this.screenLike[v.slot]) mat = this.matScreen; // already tone-mapped + sRGB-encoded bytes
    }
    if (!tex) return;
    const x = Math.max(0, v.rect.x);
    const w = Math.min(sw - x, v.rect.w);
    const h = Math.min(sh, v.rect.h);
    if (w < 4 || h < 4) return;
    const yb = sh - v.rect.y - h; // three's viewport origin is bottom-left
    r.setViewport(x, yb, w, h);
    r.setScissor(x, yb, w, h);
    const u = mat.uniforms;
    u.tMap.value = tex;
    if (uv) u.uUv.value.copy(uv);
    else u.uUv.value.set(1, 1, 0, 0);
    u.uSize.value.set(w, h);
    u.uRadius.value = v.radius;
    u.uBorder.value = v.border;
    u.uColor.value.copy(v.color);
    u.uTime.value = this.time;
    u.uWeak.value = v.weak;
    u.uLook.value = v.look;
    u.uAlpha.value = v.alpha;
    u.uFlash.value = v.flash;
    this.quad.material = mat;
    r.render(this.quadScene, this.orthoCam);
  }

  dispose(): void {
    const engine = this.ctx.engine as unknown as { render: (dt?: number) => void };
    if (this.patched && engine.render === this.patched) {
      // put back whatever was there before us (another feature's own patch stays in the chain)
      if (this.origRender && Object.prototype.hasOwnProperty.call(engine, 'render') && this.origRender !== Object.getPrototypeOf(engine).render) engine.render = this.origRender;
      else delete (engine as { render?: unknown }).render;
    }
    if (this.patched && LIVE_PIP.r === this) LIVE_PIP.r = null;
    this.patched = null;
    this.origRender = null;
    this.over = null;
    for (let i = 0; i < this.rts.length; i++) this.release(i);
    this.fbTex?.dispose();
    this.fbTex = null;
    this.matRt.dispose();
    this.matScreen.dispose();
    this.geo.dispose();
  }
}
