import * as THREE from 'three';
import type { GameContext } from '../game/contracts';
import { FAR_SQUASH_PARS, HAZE_AMOUNT_PARS, HORIZON_UNIFORMS } from '../terrain/horizon';
import { GLOBAL_UNIFORMS } from './uniforms';
import { setUpdateRange } from './nogc';
import { warmMaterials } from './warm';

/**
 * Z04 · Impostors: any object → a 16-view billboard (8 azimuths × 2 elevations, 10° and 45°) baked ONCE per kind into
 * an atlas page (MRT: albedo + alpha, world normal), drawn as ONE instanced quad per object, ONE draw call per page.
 *
 *   atlas.register('lantern', object);           // bake queued through ctx.tasks (≤ 4 views per slice)
 *   atlas.ready('lantern')                        // true once all 16 views are in
 *   const h = atlas.addCard('lantern', ax, ay, az, scale, yaw);   // ABSOLUTE anchor (the object's origin)
 *   atlas.moveCard(h, ax, ay, az, yaw); atlas.removeCard(h);
 *
 * Page = WebGLRenderTarget(size², count 2), grid 16 × 16 cells: row = kind (16 kinds per page), column = view
 * (elevation × 8 + azimuth). size = quality.current.impostorAtlasSize (2048 → 128 px views, 1024 → 64 px: cards are
 * only drawn below ~12 px on screen). The card shader picks the view from the camera-to-card vector in the object's
 * frame, cross-fades the two nearest azimuths and the two elevations, alpha-tests (no sorting), lights the baked normal
 * with the live sun (uSunDir) and sits in the same air as the terrain (W04 far squash + aerial haze): no far plane
 * clips a card, whatever its distance. The card mesh is `noOriginShift`: its LOCAL anchors are rewritten on shifts.
 * The atlas has mip levels (≤ 3, picked from the card's size on screen): a card a few pixels wide doesn't shimmer.
 * Glow: the bake stores a night glow (0..1) in the normal target's alpha: warm window light after dark. A material whose
 * look isn't just colour × vertex colour (ship windows…) describes itself with `material.userData.z04Bake: BakeHook`.
 * Owner: T7 (Z04), T1.
 */

/** How a patched material bakes: GLSL that may change `c` (albedo, linear) and `glow` (0..1, lit at night). */
export interface BakeHook {
  key: string;
  vertPars: string;
  vertMain: string;
  fragPars: string;
  fragMain: string;
  uniforms?: Record<string, { value: unknown }>;
}

export const IMPOSTOR_GRID = 16;
const VIEWS = 16;
const ELEV = [10 * (Math.PI / 180), 45 * (Math.PI / 180)];

interface KindRec {
  name: string;
  page: number;
  row: number;
  /** Bounding-sphere centre (object space) + radius. */
  cx: number;
  cy: number;
  cz: number;
  r: number;
  views: number;
  object: THREE.Object3D | null;
}

const BAKE_VERT = /* glsl */ `
#include <common>
#include <color_pars_vertex>
varying vec3 vW;
//HOOK_PARS
void main() {
  #include <color_vertex>
  //HOOK_MAIN
  vec4 p = vec4(position, 1.0);
  #ifdef USE_INSTANCING
  p = instanceMatrix * p;
  #endif
  vec4 w = modelMatrix * p;
  vW = w.xyz;
  gl_Position = projectionMatrix * viewMatrix * w;
}
`;

const BAKE_FRAG = /* glsl */ `
precision highp float;
#include <common>
#include <color_pars_fragment>
uniform vec3 uColor;
uniform vec3 uViewDir;
varying vec3 vW;
layout(location = 0) out vec4 gAlbedo;
layout(location = 1) out vec4 gNormal;
//HOOK_PARS
void main() {
  vec3 c = uColor;
  float glow = 0.0;
  #if defined(USE_COLOR) || defined(USE_INSTANCING_COLOR)
  c *= vColor.rgb;
  #endif
  //HOOK_MAIN
  vec3 n = normalize(cross(dFdx(vW), dFdy(vW)));
  if (dot(n, uViewDir) < 0.0) n = -n;
  gAlbedo = vec4(c, 1.0);
  gNormal = vec4(n * 0.5 + 0.5, clamp(glow, 0.0, 1.0));
}
`;

const CARD_VERT = /* glsl */ `
#include <common>
attribute vec3 iPos;
attribute vec4 iCard;
uniform float uNow;
uniform float uCellPx;
uniform float uViewH;
uniform vec4 uTHaze;
${FAR_SQUASH_PARS}
varying vec4 vUvA;
varying vec4 vUvB;
varying vec2 vWt;
varying vec2 vCS;
varying vec3 vWorld;
varying float vDist;
varying float vFade;
varying float vLod;
vec2 cellUv(float col, float row, vec2 q) {
  return vec2(col + 0.5 + q.x, row + 0.5 + q.y) / ${IMPOSTOR_GRID.toFixed(1)};
}
void main() {
  vec3 C = iPos;
  float R = iCard.y;
  vec3 V = cameraPosition - C;
  vec3 vd = V / max(length(V), 1e-3);
  float cy = cos(iCard.z), sy = sin(iCard.z);
  vCS = vec2(cy, sy);
  vec3 vo = vec3(vd.x * cy - vd.z * sy, vd.y, vd.x * sy + vd.z * cy);
  float af = atan(vo.x, vo.z) / (6.2831853 / 8.0);
  if (af < 0.0) af += 8.0;
  float a0 = floor(af);
  float wa = af - a0;
  float a1 = mod(a0 + 1.0, 8.0);
  a0 = mod(a0, 8.0);
  float el = asin(clamp(vo.y, -1.0, 1.0));
  float we = clamp((el - ${ELEV[0].toFixed(5)}) / ${(ELEV[1] - ELEV[0]).toFixed(5)}, 0.0, 1.0);
  vWt = vec2(wa, we);
  vec3 right = cross(vec3(0.0, 1.0, 0.0), vd);
  float rl = length(right);
  right = rl > 1e-4 ? right / rl : vec3(1.0, 0.0, 0.0);
  vec3 up = cross(vd, right);
  vec3 P = C + (right * position.x + up * position.y) * R;
  vec2 q = position.xy * 0.5 * (1.0 - 2.0 / uCellPx);
  float row = iCard.x;
  vUvA = vec4(cellUv(a0, row, q), cellUv(a1, row, q));
  vUvB = vec4(cellUv(8.0 + a0, row, q), cellUv(8.0 + a1, row, q));
  vec4 mv = viewMatrix * vec4(P, 1.0);
  vDist = length(mv.xyz);
  vWorld = P;
  vLod = clamp(log2(uCellPx * vDist / max(1.0, R * projectionMatrix[1][1] * uViewH)), 0.0, 3.0);
  if (uTHaze.z > 0.5 && vDist > uTSquash.x) mv = farSquash(mv);
  gl_Position = projectionMatrix * mv;
  vFade = clamp((uNow - iCard.w) / 0.45, 0.0, 1.0);
}
`;

const CARD_FRAG = /* glsl */ `
#include <common>
uniform sampler2D tAlb;
uniform sampler2D tNrm;
uniform vec3 uFogColor;
uniform float uFogFar;
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform float uNight;
uniform vec3 uTint;
uniform vec2 uLight;
${HAZE_AMOUNT_PARS}
varying vec4 vUvA;
varying vec4 vUvB;
varying vec2 vWt;
varying vec2 vCS;
varying vec3 vWorld;
varying float vDist;
varying float vFade;
varying float vLod;
vec4 views(sampler2D t) {
  return mix(mix(textureLod(t, vUvA.xy, vLod), textureLod(t, vUvA.zw, vLod), vWt.x), mix(textureLod(t, vUvB.xy, vLod), textureLod(t, vUvB.zw, vLod), vWt.x), vWt.y);
}
const float I_BAYER[16] = float[16](0.0, 8.0, 2.0, 10.0, 12.0, 4.0, 14.0, 6.0, 3.0, 11.0, 1.0, 9.0, 15.0, 7.0, 13.0, 5.0);
void main() {
  vec4 a = views(tAlb);
  if (a.a < 0.5 - vLod * 0.05) discard;
  if (vFade < 0.999) {
    vec2 bq = mod(floor(gl_FragCoord.xy), 4.0);
    if ((I_BAYER[int(bq.x) + int(bq.y) * 4] + 0.5) / 16.0 >= vFade) discard;
  }
  vec4 ng = views(tNrm) / a.a;
  vec3 no = ng.xyz * 2.0 - 1.0;
  vec3 n = normalize(vec3(no.x * vCS.x + no.z * vCS.y, no.y, -no.x * vCS.y + no.z * vCS.x) + vec3(0.0, 1e-4, 0.0));
  vec3 alb = a.rgb / a.a;
  float ndl = max(dot(n, uSunDir), 0.0);
  vec3 amb = mix(vec3(0.33, 0.31, 0.46), uFogColor, n.y * 0.5 + 0.5) * uLight.y;
  vec3 col = alb * (amb + uSunColor * ndl * uLight.x) * uTint;
  col += vec3(1.0, 0.76, 0.46) * ng.w * smoothstep(0.12, 0.55, uNight) * 1.15;
  float hz = hazeAmount(vDist, cameraPosition.y, vWorld.y, uFogFar);
  vec3 Vd = normalize(vWorld - cameraPosition);
  vec3 hazeCol = uFogColor + uSunColor * pow(max(dot(Vd, uSunDir), 0.0), 6.0) * (1.0 - uNight) * 0.2;
  gl_FragColor = vec4(mix(col, hazeCol, hz), 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

class Page {
  readonly rt: THREE.WebGLRenderTarget;
  readonly mesh: THREE.Mesh;
  readonly geo: THREE.InstancedBufferGeometry;
  readonly iPos: THREE.InstancedBufferAttribute;
  readonly iCard: THREE.InstancedBufferAttribute;
  readonly material: THREE.ShaderMaterial;
  /** ABSOLUTE card centres (dense). */
  readonly ax: Float64Array;
  readonly ay: Float64Array;
  readonly az: Float64Array;
  /** dense → handle */
  readonly handleOf: Int32Array;
  n = 0;
  kinds = 0;

  constructor(readonly index: number, readonly size: number, readonly cap: number, tint: THREE.Vector3) {
    this.rt = new THREE.WebGLRenderTarget(size, size, {
      count: 2, type: THREE.UnsignedByteType, format: THREE.RGBAFormat, minFilter: THREE.LinearMipmapLinearFilter,
      magFilter: THREE.LinearFilter, generateMipmaps: true, depthBuffer: true, stencilBuffer: false,
    });
    for (const t of this.rt.textures) {
      t.colorSpace = THREE.NoColorSpace;
      t.mipmapsAutoUpdate = false; // only after the last view of a kind (bakeSlice)
    }
    const geo = (this.geo = new THREE.InstancedBufferGeometry());
    geo.setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], 3));
    geo.setIndex([0, 1, 2, 0, 2, 3]);
    this.iPos = new THREE.InstancedBufferAttribute(new Float32Array(cap * 3), 3);
    this.iCard = new THREE.InstancedBufferAttribute(new Float32Array(cap * 4), 4);
    this.iPos.setUsage(THREE.DynamicDrawUsage);
    this.iCard.setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('iPos', this.iPos);
    geo.setAttribute('iCard', this.iCard);
    geo.instanceCount = 0;
    this.ax = new Float64Array(cap);
    this.ay = new Float64Array(cap);
    this.az = new Float64Array(cap);
    this.handleOf = new Int32Array(cap);
    const G = GLOBAL_UNIFORMS;
    this.material = new THREE.ShaderMaterial({
      name: 'z04.impostor',
      vertexShader: CARD_VERT,
      fragmentShader: CARD_FRAG,
      uniforms: {
        tAlb: { value: this.rt.textures[0] },
        tNrm: { value: this.rt.textures[1] },
        uNow: SHARED.uNow,
        uCellPx: { value: size / IMPOSTOR_GRID },
        uViewH: SHARED.uViewH,
        uTint: { value: tint },
        uLight: SHARED.uLight,
        uTSquash: HORIZON_UNIFORMS.uTSquash,
        uTHaze: HORIZON_UNIFORMS.uTHaze,
        uHHaze: HORIZON_UNIFORMS.uHHaze,
        uFogColor: G.uFogColor,
        uFogFar: G.uFogFar,
        uSunDir: G.uSunDir,
        uSunColor: G.uSunColor,
        uNight: G.uNight,
      },
      side: THREE.DoubleSide,
    });
    this.mesh = new THREE.Mesh(geo, this.material);
    this.mesh.name = `z04.impostors#${index}`;
    this.mesh.frustumCulled = false; // far squash: cards beyond the far plane are still drawn
    this.mesh.matrixAutoUpdate = false;
    this.mesh.userData.noOriginShift = true; // LOCAL anchors are rewritten by onOriginShift
    this.mesh.userData.owner = 'lod';
    this.mesh.visible = false;
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.geo.dispose();
    this.material.dispose();
    this.rt.dispose();
  }
}

/** Uniform objects shared by every page (written once per frame). */
const SHARED = {
  uNow: { value: 0 },
  /** Drawing-buffer height (px): the cards' mip level. */
  uViewH: { value: 720 },
  /** x = sun, y = ambient (live: CONFIG.features.lod.card) */
  uLight: { value: new THREE.Vector2(1.1, 0.55) },
};

const _cam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.01, 10);
const _box = new THREE.Box3();
const _sph = new THREE.Sphere();
const _clear = new THREE.Color();
const _dir = new THREE.Vector3();
const _ctr = new THREE.Vector3();

export class ImpostorAtlas {
  private kinds = new Map<string, KindRec>();
  private pages: Page[] = [];
  private queue: KindRec[] = [];
  private bakeMats = new Map<string, THREE.ShaderMaterial>();
  private scene = new THREE.Scene();
  /** handle → page (−1 = free), handle → dense index */
  private hPage = new Int16Array(256).fill(-1);
  private hDense = new Int32Array(256);
  private hFree: number[] = [];
  private hNext = 0;
  private tasking = false;
  /** Debug tint (?lod): impostors purple. */
  readonly tint = new THREE.Vector3(1, 1, 1);
  readonly stats = { kinds: 0, baked: 0, pages: 0, cards: 0, bakeMs: 0 };

  constructor(
    private ctx: GameContext,
    private cardsPerPage = 2048,
  ) {
    this.scene.matrixWorldAutoUpdate = true;
  }

  /** Pixel size of the atlas pages created from now on. */
  private pageSize(): number {
    const q = this.ctx.quality.current as { impostorAtlasSize?: number };
    const s = q.impostorAtlasSize ?? 2048;
    return Math.max(256, Math.min(4096, s | 0));
  }

  has(kind: string): boolean {
    return this.kinds.has(kind);
  }

  ready(kind: string): boolean {
    const k = this.kinds.get(kind);
    return !!k && k.views >= VIEWS;
  }

  /** Bounding radius (object space) of a registered kind; 0 = unknown. */
  radiusOf(kind: string): number {
    return this.kinds.get(kind)?.r ?? 0;
  }

  /**
   * Bake `object` (its own origin = the card anchor, its rotation/scale ignored) as `kind`. The object is borrowed
   * during each bake slice (its parent + transform are restored after every slice); don't dispose it until ready().
   * Re-registering a kind re-bakes it into the same cell (e.g. a damaged silhouette).
   */
  register(kind: string, object: THREE.Object3D): void {
    let k = this.kinds.get(kind);
    if (!k) {
      let page = this.pages.find((p) => p.kinds < IMPOSTOR_GRID) ?? null;
      if (!page) page = this.newPage();
      k = { name: kind, page: page.index, row: page.kinds++, cx: 0, cy: 0, cz: 0, r: 1, views: 0, object: null };
      this.kinds.set(kind, k);
      this.stats.kinds = this.kinds.size;
    }
    k.object = object;
    k.views = 0;
    this.measure(k, object);
    if (!this.queue.includes(k)) this.queue.push(k);
    if (!this.tasking) {
      this.tasking = true;
      this.ctx.tasks.enqueue('lod', () => this.bakeSlice(), 1);
    }
  }

  /** Bake every queued kind now (unbudgeted: tests, the loading bar). */
  flush(): void {
    while (this.queue.length) this.bakeSlice(VIEWS);
  }

  private newPage(): Page {
    const p = new Page(this.pages.length, this.pageSize(), this.cardsPerPage, this.tint);
    this.pages.push(p);
    this.ctx.engine.scene.add(p.mesh);
    p.mesh.updateMatrixWorld(true);
    this.stats.pages = this.pages.length;
    try {
      warmMaterials(this.ctx, [{ material: p.material, geometry: p.geo }]);
    } catch {
      /* warm-up is an optimisation */
    }
    return p;
  }

  private measure(k: KindRec, o: THREE.Object3D): void {
    const parent = o.parent;
    const pos = o.position.clone(), quat = o.quaternion.clone(), scl = o.scale.clone();
    o.position.set(0, 0, 0);
    o.quaternion.identity();
    o.scale.set(1, 1, 1);
    o.updateMatrixWorld(true);
    if (parent) {
      // world transform of the object without its parent: measure in a detached frame
      parent.remove(o);
      o.updateMatrixWorld(true);
    }
    _box.setFromObject(o, true);
    if (_box.isEmpty()) _box.set(_ctr.set(-1, -1, -1), new THREE.Vector3(1, 1, 1));
    _box.getBoundingSphere(_sph);
    k.cx = _sph.center.x;
    k.cy = _sph.center.y;
    k.cz = _sph.center.z;
    k.r = Math.max(0.5, _sph.radius);
    o.position.copy(pos);
    o.quaternion.copy(quat);
    o.scale.copy(scl);
    if (parent) parent.add(o);
    o.updateMatrixWorld(true);
  }

  private bakeMaterial(vc: boolean, color: THREE.Color, hook?: BakeHook): THREE.ShaderMaterial {
    const key = `${vc ? 1 : 0}|${color.getHexString()}|${hook?.key ?? ''}`;
    let m = this.bakeMats.get(key);
    if (!m) {
      m = new THREE.ShaderMaterial({
        name: 'z04.bake',
        glslVersion: THREE.GLSL3,
        vertexShader: BAKE_VERT.replace('//HOOK_PARS', hook?.vertPars ?? '').replace('//HOOK_MAIN', hook?.vertMain ?? ''),
        fragmentShader: BAKE_FRAG.replace('//HOOK_PARS', hook?.fragPars ?? '').replace('//HOOK_MAIN', hook?.fragMain ?? ''),
        uniforms: { ...hook?.uniforms, uColor: { value: color.clone() }, uViewDir: { value: new THREE.Vector3() } },
        vertexColors: vc,
        side: THREE.DoubleSide,
      });
      if (this.bakeMats.size < 512) this.bakeMats.set(key, m);
    }
    return m;
  }

  /** One ctx.tasks slice: ≤ `views` views of the first queued kind (the object is borrowed for this slice only). */
  private bakeSlice(views = 4): boolean {
    const k = this.queue[0];
    if (!k) {
      this.tasking = false;
      return true;
    }
    const o = k.object;
    if (!o) {
      this.queue.shift();
      return this.queue.length === 0 ? ((this.tasking = false), true) : false;
    }
    const t0 = performance.now();
    const page = this.pages[k.page];
    const r = this.ctx.engine.renderer;
    // borrow the object: detached, identity transform, bake materials
    const parent = o.parent;
    const pos = o.position.clone(), quat = o.quaternion.clone(), scl = o.scale.clone(), vis = o.visible;
    o.position.set(0, 0, 0);
    o.quaternion.identity();
    o.scale.set(1, 1, 1);
    o.visible = true;
    this.scene.add(o);
    const swaps: [THREE.Mesh, THREE.Material | THREE.Material[], boolean][] = [];
    o.traverse((c) => {
      const m = c as THREE.Mesh;
      if (!m.isMesh && !(c as THREE.Points).isPoints) return;
      const src = Array.isArray(m.material) ? m.material[0] : m.material;
      const col = (src as THREE.MeshStandardMaterial | undefined)?.color;
      const vc = !!(m.geometry?.getAttribute('color') && (src as THREE.Material | undefined)?.vertexColors);
      swaps.push([m, m.material, m.visible]);
      m.material = this.bakeMaterial(vc, col instanceof THREE.Color ? col : _clear.setRGB(1, 1, 1), (src as THREE.Material | undefined)?.userData.z04Bake as BakeHook | undefined);
    });
    o.updateMatrixWorld(true);
    // renderer state
    const prevRT = r.getRenderTarget();
    const prevAuto = r.autoClear;
    r.getClearColor(_clear);
    const prevAlpha = r.getClearAlpha();
    const prevShadow = r.shadowMap.autoUpdate;
    r.shadowMap.autoUpdate = false;
    r.autoClear = false;
    r.setClearColor(0x000000, 0);
    // the cell goes through the target's own viewport / scissor (renderer.setViewport is in canvas pixels × DPR)
    const rt = page.rt;
    rt.scissorTest = true;
    const cell = page.size / IMPOSTOR_GRID;
    const R = k.r;
    _cam.left = -R;
    _cam.right = R;
    _cam.top = R;
    _cam.bottom = -R;
    _cam.near = R * 0.01;
    _cam.far = R * 4;
    _cam.updateProjectionMatrix();
    _ctr.set(k.cx, k.cy, k.cz);
    let done = 0;
    try {
      while (k.views < VIEWS && done < views) {
        const v = k.views;
        const e = v >= 8 ? 1 : 0, a = v % 8;
        const th = (a * Math.PI * 2) / 8, ph = ELEV[e];
        _dir.set(Math.sin(th) * Math.cos(ph), Math.sin(ph), Math.cos(th) * Math.cos(ph));
        _cam.position.copy(_ctr).addScaledVector(_dir, R * 2);
        _cam.up.set(0, 1, 0);
        _cam.lookAt(_ctr);
        _cam.updateMatrixWorld(true);
        for (const s of swaps) (s[0].material as THREE.ShaderMaterial).uniforms.uViewDir.value.copy(_dir);
        const x = (e * 8 + a) * cell, y = k.row * cell;
        rt.viewport.set(x, y, cell, cell);
        rt.scissor.set(x, y, cell, cell);
        r.setRenderTarget(rt);
        r.clear(true, true, false);
        if (v === VIEWS - 1) for (const t of rt.textures) t.mipmapsAutoUpdate = true;
        r.render(this.scene, _cam);
        k.views++;
        done++;
      }
    } finally {
      for (const t of rt.textures) t.mipmapsAutoUpdate = false;
      rt.viewport.set(0, 0, page.size, page.size);
      rt.scissor.set(0, 0, page.size, page.size);
      rt.scissorTest = false;
      r.setRenderTarget(prevRT);
      r.setClearColor(_clear, prevAlpha);
      r.autoClear = prevAuto;
      r.shadowMap.autoUpdate = prevShadow;
      for (const s of swaps) {
        s[0].material = s[1];
        s[0].visible = s[2];
      }
      this.scene.remove(o);
      o.position.copy(pos);
      o.quaternion.copy(quat);
      o.scale.copy(scl);
      o.visible = vis;
      if (parent) parent.add(o);
      o.updateMatrixWorld(true);
    }
    this.stats.bakeMs += performance.now() - t0;
    if (k.views >= VIEWS) {
      k.object = null;
      this.queue.shift();
      this.stats.baked++;
      page.mesh.visible = page.n > 0;
    }
    if (this.queue.length === 0) {
      this.tasking = false;
      return true;
    }
    return false;
  }

  // ─────────────────────────────── cards ───────────────────────────────
  /** A card of a registered kind at an ABSOLUTE anchor (the object's origin). −1 = unknown kind / page full. */
  addCard(kind: string, ax: number, ay: number, az: number, scale = 1, yaw = 0): number {
    const k = this.kinds.get(kind);
    if (!k) return -1;
    const p = this.pages[k.page];
    if (p.n >= p.cap) return -1;
    let h = this.hFree.length ? this.hFree.pop()! : this.hNext++;
    if (h >= this.hPage.length) {
      const np = new Int16Array(this.hPage.length * 2).fill(-1);
      np.set(this.hPage);
      this.hPage = np;
      const nd = new Int32Array(this.hDense.length * 2);
      nd.set(this.hDense);
      this.hDense = nd;
    }
    const d = p.n++;
    this.hPage[h] = p.index;
    this.hDense[h] = d;
    p.handleOf[d] = h;
    const c = p.iCard.array as Float32Array;
    c[d * 4] = k.row;
    c[d * 4 + 1] = k.r * scale;
    c[d * 4 + 2] = yaw;
    c[d * 4 + 3] = SHARED.uNow.value;
    this.place(p, d, k, ax, ay, az, scale, yaw);
    setUpdateRange(p.iCard, p.n * 4);
    p.geo.instanceCount = p.n;
    p.mesh.visible = this.ready(kind);
    this.stats.cards++;
    return h;
  }

  private place(p: Page, d: number, k: KindRec, ax: number, ay: number, az: number, scale: number, yaw: number): void {
    const cs = Math.cos(yaw), sn = Math.sin(yaw);
    // centre = anchor + R_y(yaw)·c·scale
    p.ax[d] = ax + (k.cx * cs + k.cz * sn) * scale;
    p.ay[d] = ay + k.cy * scale;
    p.az[d] = az + (-k.cx * sn + k.cz * cs) * scale;
    const o = this.ctx.origin.offset;
    const a = p.iPos.array as Float32Array;
    a[d * 3] = p.ax[d] - o.x;
    a[d * 3 + 1] = p.ay[d];
    a[d * 3 + 2] = p.az[d] - o.z;
    setUpdateRange(p.iPos, p.n * 3);
  }

  moveCard(h: number, ax: number, ay: number, az: number, yaw?: number, scale?: number): void {
    const pi = h >= 0 && h < this.hPage.length ? this.hPage[h] : -1;
    if (pi < 0) return;
    const p = this.pages[pi];
    const d = this.hDense[h];
    const c = p.iCard.array as Float32Array;
    const row = c[d * 4];
    let k: KindRec | null = null;
    for (const kk of this.kinds.values())
      if (kk.page === pi && kk.row === row) {
        k = kk;
        break;
      }
    if (!k) return;
    const sc = scale ?? c[d * 4 + 1] / k.r;
    if (yaw !== undefined) c[d * 4 + 2] = yaw;
    c[d * 4 + 1] = k.r * sc;
    setUpdateRange(p.iCard, p.n * 4);
    this.place(p, d, k, ax, ay, az, sc, c[d * 4 + 2]);
  }

  removeCard(h: number): void {
    const pi = h >= 0 && h < this.hPage.length ? this.hPage[h] : -1;
    if (pi < 0) return;
    const p = this.pages[pi];
    const d = this.hDense[h];
    const last = --p.n;
    if (d !== last) {
      const a = p.iPos.array as Float32Array, c = p.iCard.array as Float32Array;
      for (let j = 0; j < 3; j++) a[d * 3 + j] = a[last * 3 + j];
      for (let j = 0; j < 4; j++) c[d * 4 + j] = c[last * 4 + j];
      p.ax[d] = p.ax[last];
      p.ay[d] = p.ay[last];
      p.az[d] = p.az[last];
      const mh = p.handleOf[last];
      p.handleOf[d] = mh;
      this.hDense[mh] = d;
      setUpdateRange(p.iPos, p.n * 3);
      setUpdateRange(p.iCard, p.n * 4);
    }
    this.hPage[h] = -1;
    this.hFree.push(h);
    p.geo.instanceCount = p.n;
    if (p.n === 0) p.mesh.visible = false;
    this.stats.cards--;
  }

  /** Per frame: the fade clock + light tunables; a page becomes visible once its first kind is baked. */
  update(now: number, sun: number, amb: number): void {
    SHARED.uNow.value = now;
    SHARED.uViewH.value = this.ctx.engine.renderer.domElement.height || 720;
    SHARED.uLight.value.set(sun, amb);
  }

  onOriginShift(): void {
    const o = this.ctx.origin.offset;
    for (const p of this.pages) {
      if (p.n === 0) continue;
      const a = p.iPos.array as Float32Array;
      for (let d = 0; d < p.n; d++) {
        a[d * 3] = p.ax[d] - o.x;
        a[d * 3 + 2] = p.az[d] - o.z;
      }
      setUpdateRange(p.iPos, p.n * 3);
    }
  }

  dispose(): void {
    this.ctx.tasks.cancel('lod');
    for (const p of this.pages) p.dispose();
    this.pages.length = 0;
    for (const m of this.bakeMats.values()) m.dispose();
    this.bakeMats.clear();
    this.kinds.clear();
    this.queue.length = 0;
  }
}
