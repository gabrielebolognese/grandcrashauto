import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { warmMaterials } from '../../core/warm';
import { BQ } from './config';
import { DECK_H, SCREEN_H, SCREEN_W, SCREEN_Y, SCREEN_Z, type Site } from './Site';

/**
 * T8-N11 · the LED wall: 12 × 6 instanced tiles (40 × 18 m) whose faces show a LIVE feed: a stage drone camera
 * (child of the site root) rendered into a small render target at 10 Hz with the wall itself hidden (no feedback),
 * then drawn through an LED look (pixel grid, scanline, colour bleed, strobe) with a lower third from a 512 × 64 canvas
 * rewritten only when its text changes. Phones / low quality: a beat visualiser instead of the feed. Tiles knocked
 * off fall, tumble and keep glowing with the last frame; all gone = the feed stops.
 */

export const COLS = 12;
export const ROWS = 6;
const TW = SCREEN_W / COLS;
const TH = SCREEN_H / ROWS;

const VERT = /* glsl */ `
attribute vec2 iTile;
attribute float aFront;
varying vec2 vUv;
varying vec2 vWall;
varying float vFront;
varying vec3 vN;
void main() {
  vUv = uv;
  vWall = (iTile + uv) / vec2(${COLS}.0, ${ROWS}.0);
  vFront = aFront;
  vN = normalize(mat3(modelMatrix * instanceMatrix) * normal);
  gl_Position = projectionMatrix * modelViewMatrix * instanceMatrix * vec4(position, 1.0);
}
`;
const FRAG = /* glsl */ `
#include <common>
uniform sampler2D tFeed;
uniform sampler2D tText;
uniform float uFeedOn;
uniform float uText;
uniform float uStrobe;
uniform float uBeat;
uniform float uEnergy;
uniform float uKiss;
uniform float uTT;
uniform vec2 uRes;
uniform float uBright;
varying vec2 vUv;
varying vec2 vWall;
varying float vFront;
varying vec3 vN;
vec3 visual(vec2 w) {
  float bars = 24.0;
  float bx = floor(w.x * bars);
  float h = 0.15 + 0.75 * uEnergy * (0.5 + 0.5 * sin(bx * 1.7 + uBeat * 6.2832)) * (1.0 - fract(uBeat) * 0.6);
  float on = step(w.y, h);
  vec3 c = mix(vec3(1.0, 0.37, 0.64), vec3(0.36, 0.78, 0.84), w.x);
  vec2 q = (w - 0.5) * vec2(2.2, 1.0);
  float ring = 1.0 - smoothstep(0.0, 0.03, abs(length(q) - 0.25 - 0.08 * fract(uBeat)));
  return c * on * 1.4 + vec3(1.0, 0.9, 0.6) * ring * uEnergy;
}
void main() {
  if (vFront < 0.5) {
    float l = 0.25 + 0.5 * max(0.0, dot(vN, normalize(vec3(0.3, 0.8, 0.2))));
    gl_FragColor = vec4(vec3(0.05, 0.05, 0.06) * l, 1.0);
    return;
  }
  vec2 w = vWall;
  vec3 col;
  if (uFeedOn > 0.5) {
    // colour bleed: a little horizontal smear + scanline
    vec2 px = 1.0 / uRes;
    col = texture2D(tFeed, w).rgb * 0.7 + texture2D(tFeed, w + vec2(px.x, 0.0)).rgb * 0.15 + texture2D(tFeed, w - vec2(px.x, 0.0)).rgb * 0.15;
    col = col / (1.0 + col * 0.35) * 1.5;
    col *= 0.85 + 0.15 * sin(w.y * uRes.y * 3.14159 * 2.0 + uTT * 12.0);
  } else col = visual(w);
  // the kiss-cam frame
  if (uKiss > 0.5) {
    vec2 k = abs(w - vec2(0.5, 0.55));
    float fr = step(0.4, k.x) * step(k.x, 0.43) * step(k.y, 0.4) + step(0.37, k.y) * step(k.y, 0.4) * step(k.x, 0.43);
    col = mix(col, vec3(1.0, 0.3, 0.55) * 2.0, clamp(fr, 0.0, 1.0));
  }
  // lower third
  if (uText > 0.5 && w.y < 0.2 && w.x > 0.04 && w.x < 0.96) {
    vec4 t = texture2D(tText, vec2((w.x - 0.04) / 0.92, w.y / 0.2));
    col = mix(col, t.rgb * 1.6, t.a);
  }
  // LED pixel grid
  vec2 g = fract(w * uRes);
  float cell = smoothstep(0.0, 0.18, g.x) * (1.0 - smoothstep(0.82, 1.0, g.x)) * smoothstep(0.0, 0.18, g.y) * (1.0 - smoothstep(0.82, 1.0, g.y));
  col *= 0.35 + 0.75 * cell;
  col += vec3(uStrobe) * 2.5;
  // tile seams
  vec2 e = min(vUv, 1.0 - vUv);
  col *= smoothstep(0.0, 0.015, min(e.x, e.y)) * 0.6 + 0.4;
  gl_FragColor = vec4(col * uBright, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3(1, 1, 1);
const _e = new THREE.Euler();
const _t = new THREE.Vector3();

export interface TileState {
  /** 0 up · 1 falling · 2 down. */
  state: number;
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  rx: number;
  ry: number;
  rz: number;
  wx: number;
  wy: number;
  wz: number;
  hp: number;
}

/** Session cache of the LED material + its uniforms (compiled once). */
let cached: { mat: THREE.ShaderMaterial; U: Record<string, THREE.IUniform> } | null = null;

export class Screen {
  readonly tiles: THREE.InstancedMesh;
  private mat: THREE.ShaderMaterial;
  private geo: THREE.BufferGeometry;
  private rt: THREE.WebGLRenderTarget | null = null;
  readonly cam: THREE.PerspectiveCamera;
  private textCv: HTMLCanvasElement;
  private textTex: THREE.CanvasTexture;
  private text = '';
  private refreshT = 0;
  readonly T: TileState[] = [];
  alive = COLS * ROWS;
  /** The feed renders (not phones / low quality, tiles left). */
  feed = false;
  frames = 0;
  /** What the drone frames: 'player' | 'incoming' | 'crowd' | 'moment' | 'off'. */
  framing = 'off';
  private orbit = 0;
  private kissT = 0;
  private readonly kissP = new THREE.Vector3();
  readonly U: Record<string, THREE.IUniform>;
  /** Called around the drone's pass (on = before): the crowd turns its billboards to the drone. */
  onPass: ((cam: THREE.PerspectiveCamera, before: boolean) => void) | null = null;

  constructor(private readonly ctx: GameContext, private readonly site: Site) {
    const g = new THREE.BoxGeometry(TW - 0.04, TH - 0.04, 0.35);
    // aFront = the −z face (toward the crowd) of each tile
    const n = g.getAttribute('normal') as THREE.BufferAttribute;
    const front = new Float32Array(n.count);
    for (let i = 0; i < n.count; i++) front[i] = n.getZ(i) < -0.5 ? 1 : 0;
    g.setAttribute('aFront', new THREE.BufferAttribute(front, 1));
    // the −z face's u already runs +x → −x = left → right as seen from the crowd
    const tile = new Float32Array(COLS * ROWS * 2);
    for (let r = 0; r < ROWS; r++) for (let c = 0; c < COLS; c++) {
      // col 0 = the crowd's left = site +x (the crowd faces +z: its left is +x)
      tile[(r * COLS + c) * 2] = c;
      tile[(r * COLS + c) * 2 + 1] = r;
    }
    const ig = new THREE.InstancedBufferGeometry();
    ig.index = g.index;
    for (const k of ['position', 'normal', 'uv', 'aFront']) ig.setAttribute(k, g.getAttribute(k));
    ig.setAttribute('iTile', new THREE.InstancedBufferAttribute(tile, 2));
    this.geo = ig;
    this.textCv = document.createElement('canvas');
    this.textCv.width = 512;
    this.textCv.height = 64;
    this.textTex = new THREE.CanvasTexture(this.textCv);
    this.textTex.colorSpace = THREE.SRGBColorSpace;
    this.U = cached?.U ?? {
      tFeed: { value: null },
      tText: { value: this.textTex },
      uFeedOn: { value: 0 },
      uText: { value: 0 },
      uStrobe: { value: 0 },
      uBeat: { value: 0 },
      uEnergy: { value: 0 },
      uKiss: { value: 0 },
      uTT: { value: 0 },
      uRes: { value: new THREE.Vector2(BQ.screenW, BQ.screenH) },
      uBright: { value: 1 },
    };
    this.U.tText.value = this.textTex;
    const fresh = !cached;
    this.mat = cached?.mat ?? new THREE.ShaderMaterial({ uniforms: this.U, vertexShader: VERT, fragmentShader: FRAG });
    this.mat.name = 'bassquake-led';
    cached = { mat: this.mat, U: this.U };
    this.tiles = new THREE.InstancedMesh(ig, this.mat, COLS * ROWS);
    this.tiles.name = 'bassquake.screen';
    this.tiles.frustumCulled = false;
    this.tiles.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    for (let r = 0; r < ROWS; r++) for (let c = 0; c < COLS; c++) {
      const x = SCREEN_W / 2 - TW * (c + 0.5), y = SCREEN_Y + TH * (r + 0.5);
      this.T.push({ state: 0, x, y, z: SCREEN_Z, vx: 0, vy: 0, vz: 0, rx: 0, ry: 0, rz: 0, wx: 0, wy: 0, wz: 0, hp: BQ.tileHp });
    }
    this.cam = new THREE.PerspectiveCamera(42, SCREEN_W / SCREEN_H, 0.5, 300);
    this.cam.name = 'bassquake.drone';
    site.root.add(this.tiles, this.cam);
    this.reset();
    if (fresh) {
      try {
        warmMaterials(ctx, [{ material: this.mat, geometry: ig, instanced: true }]);
      } catch {
        /* best effort */
      }
    }
    g.dispose();
  }

  reset(): void {
    for (let i = 0; i < this.T.length; i++) {
      const s = this.T[i];
      s.state = 0;
      s.hp = BQ.tileHp;
      s.rx = s.ry = s.rz = 0;
      const c = i % COLS, r = (i / COLS) | 0;
      s.x = SCREEN_W / 2 - TW * (c + 0.5);
      s.y = SCREEN_Y + TH * (r + 0.5);
      s.z = SCREEN_Z;
      _m.makeTranslation(s.x, s.y, s.z);
      this.tiles.setMatrixAt(i, _m);
    }
    this.alive = this.T.length;
    this.tiles.instanceMatrix.needsUpdate = true;
    const low = this.ctx.quality.isMobile || this.ctx.quality.level === 'low';
    this.feed = !low;
    if (this.feed && !this.rt) {
      this.rt = new THREE.WebGLRenderTarget(BQ.screenW, BQ.screenH, { depthBuffer: true, type: THREE.HalfFloatType });
      this.rt.texture.name = 'bassquake.feed';
      this.rt.texture.colorSpace = THREE.LinearSRGBColorSpace;
    }
    this.U.tFeed.value = this.rt?.texture ?? null;
    this.U.uFeedOn.value = this.feed ? 1 : 0;
    this.U.uRes.value.set(low ? BQ.screenW / 2 : BQ.screenW, low ? BQ.screenH / 2 : BQ.screenH);
  }

  /** Lower third: a new text rewrites the canvas (only then). '' hides it. */
  setText(s: string): void {
    if (s === this.text) return;
    this.text = s;
    this.U.uText.value = s ? 1 : 0;
    if (!s) return;
    const g = this.textCv.getContext('2d');
    if (!g) return;
    g.clearRect(0, 0, 512, 64);
    g.fillStyle = 'rgba(21,22,27,0.82)';
    g.fillRect(0, 8, 512, 48);
    g.fillStyle = '#ff5fa2';
    g.fillRect(0, 8, 10, 48);
    g.fillStyle = '#fff4e0';
    g.font = '800 30px system-ui, sans-serif';
    g.textBaseline = 'middle';
    g.fillText(s, 22, 33, 480);
    this.textTex.needsUpdate = true;
  }

  /** Knock tile i off the wall with a site-frame velocity. */
  knock(i: number, vx: number, vy: number, vz: number): boolean {
    const s = this.T[i];
    if (!s || s.state !== 0) return false;
    s.state = 1;
    s.vx = vx;
    s.vy = vy;
    s.vz = vz;
    s.wx = (Math.random() - 0.5) * 4;
    s.wy = (Math.random() - 0.5) * 2;
    s.wz = (Math.random() - 0.5) * 4;
    this.alive--;
    return true;
  }

  /** Tiles within r of a site point get knocked away from it (speed k at the centre). Returns tiles knocked. */
  hitAt(x: number, y: number, z: number, r: number, k: number, dirX = 0, dirZ = 1): number {
    let n = 0;
    for (let i = 0; i < this.T.length; i++) {
      const s = this.T[i];
      if (s.state !== 0) continue;
      const dx = s.x - x, dy = s.y - y, dz = s.z - z;
      const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
      if (d > r) continue;
      const f = 1 - d / r;
      if (this.knock(i, dirX * k * f + dx * 0.5, 2 + k * 0.3 * f + dy * 0.2, dirZ * k * f + 1)) n++;
    }
    return n;
  }

  /** Falling tiles: ballistic + tumble onto the deck / the ground (site frame). */
  step(dt: number): boolean {
    let moved = false;
    for (let i = 0; i < this.T.length; i++) {
      const s = this.T[i];
      if (s.state !== 1) continue;
      moved = true;
      s.vy -= 9.8 * dt;
      s.x += s.vx * dt;
      s.y += s.vy * dt;
      s.z += s.vz * dt;
      s.rx += s.wx * dt;
      s.ry += s.wy * dt;
      s.rz += s.wz * dt;
      const onDeck = Math.abs(s.x) < 36 && s.z > 110 && s.z < 138;
      const floor = (onDeck ? DECK_H : this.site.ground(s.x, s.z)) + 0.2;
      if (s.y <= floor) {
        s.y = floor;
        if (Math.abs(s.vy) > 3) {
          s.vy = -s.vy * 0.25;
          s.vx *= 0.5;
          s.vz *= 0.5;
          s.wx *= 0.5;
          s.wz *= 0.5;
        } else {
          s.state = 2;
          // lie face up or face down, glowing
          s.rx = Math.random() < 0.6 ? -Math.PI / 2 : Math.PI / 2;
          s.rz = 0;
        }
      }
      _e.set(s.rx, s.ry, s.rz);
      _q.setFromEuler(_e);
      _m.compose(_p.set(s.x, s.y, s.z), _q, _s);
      this.tiles.setMatrixAt(i, _m);
    }
    if (moved) this.tiles.instanceMatrix.needsUpdate = true;
    return moved;
  }

  /**
   * Per frame: the uniforms + (at 10 Hz) the drone's pass. player = SITE-frame position / velocity of whoever you are;
   * moment = a site point worth framing (a car flying, a ragdoll) or null.
   */
  update(realDt: number, t: number, beat: number, energy: number, strobe: number, night: number,
    px: number, py: number, pz: number, pvx: number, pvz: number, playerSeen: boolean, moment: THREE.Vector3 | null, crowdFocus: () => THREE.Vector3): void {
    const U = this.U;
    U.uTT.value = t;
    U.uBeat.value = beat;
    U.uEnergy.value = energy;
    U.uStrobe.value = strobe;
    U.uBright.value = 0.9 + night * 0.5;
    if (this.alive <= 0) {
      U.uFeedOn.value = this.feed ? 1 : 0;
      this.framing = 'off';
      return;
    }
    // framing
    const speed = Math.sqrt(pvx * pvx + pvz * pvz);
    const dScreen = Math.sqrt(px * px + (pz - SCREEN_Z) * (pz - SCREEN_Z));
    const closing = pvz > 6 && pz < SCREEN_Z && dScreen < 70 && Math.abs(px) < SCREEN_W && py < SCREEN_Y + SCREEN_H + 4;
    this.kissT -= realDt;
    let kiss = 0;
    const cam = this.cam;
    if (closing && playerSeen) {
      // the camera behind the wall's centre: your windshield coming at it
      this.framing = 'incoming';
      cam.position.set(0, SCREEN_Y + SCREEN_H * 0.4, SCREEN_Z - 0.8);
      _t.set(px, py + 1.2, pz);
      cam.fov = 34;
    } else if (playerSeen) {
      this.framing = 'player';
      this.orbit += realDt * (0.22 + Math.min(0.4, speed * 0.01));
      const R = 11 + Math.min(18, speed * 0.45);
      cam.position.set(px + Math.cos(this.orbit) * R, py + 4.5 + Math.sin(this.orbit * 0.7) * 1.5, pz + Math.sin(this.orbit) * R);
      _t.set(px, py + 1.2, pz);
      cam.fov = 40;
    } else if (moment) {
      this.framing = 'moment';
      cam.position.set(moment.x * 0.6, Math.max(moment.y + 10, 14), DECK_H + 100);
      _t.copy(moment);
      cam.fov = 30;
    } else {
      // the kiss cam: a slow push on somebody in the crowd, a new face every 7 s
      this.framing = 'crowd';
      kiss = 1;
      if (this.kissT <= 0) {
        this.kissT = 7;
        this.kissP.copy(crowdFocus());
      }
      const k = 1 - this.kissT / 7;
      cam.position.set(this.kissP.x * 0.3, 14 - k * 3, 108);
      _t.set(this.kissP.x, this.kissP.y + 1.5, this.kissP.z);
      cam.fov = 14 - k * 4;
    }
    U.uKiss.value = kiss;
    cam.updateProjectionMatrix();
    // the camera is a child of the site root: aim it in the site frame
    cam.up.set(0, 1, 0);
    cam.lookAt(this.site.root.localToWorld(_p.copy(_t)));
    if (!this.feed || !this.rt) return;
    this.refreshT -= realDt;
    if (this.refreshT > 0) return;
    this.refreshT = 1 / Math.max(1, BQ.screenHz);
    this.pass();
  }

  private pass(): void {
    const ctx = this.ctx;
    const r = ctx.engine.renderer;
    const rt = this.rt;
    if (!rt) return;
    const prevTarget = r.getRenderTarget();
    const prevShadow = r.shadowMap.autoUpdate;
    const prevAuto = r.autoClear;
    const vis = this.tiles.visible;
    try {
      this.tiles.visible = false;
      r.shadowMap.autoUpdate = false;
      this.cam.updateMatrixWorld();
      this.cam.layers.mask = ctx.engine.camera.layers.mask;
      this.onPass?.(this.cam, true);
      r.setRenderTarget(rt);
      r.autoClear = true;
      r.clear();
      r.render(ctx.engine.scene, this.cam);
      this.frames++;
    } catch {
      this.feed = false;
      this.U.uFeedOn.value = 0;
    } finally {
      this.onPass?.(this.cam, false);
      this.tiles.visible = vis;
      r.setRenderTarget(prevTarget);
      r.shadowMap.autoUpdate = prevShadow;
      r.autoClear = prevAuto;
    }
  }

  dispose(): void {
    this.tiles.removeFromParent();
    this.cam.removeFromParent();
    this.tiles.dispose();
    this.geo.dispose();
    this.U.tFeed.value = null;
    this.U.tText.value = null;
    this.rt?.dispose();
    this.rt = null;
    this.textTex.dispose();
  }
}
