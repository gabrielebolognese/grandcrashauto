import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { warmMaterials } from '../../core/warm';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';

/**
 * E09 · the molten heart of the crater: ONE mesh (a polar grid conformed to W06's crater bowl, h − depth·(1 − u²)),
 * glowing cells of lava under a crust that closes as it cools (`lavaCoolS`), a dim red glow left in the cracks for
 * good (drive to the rim at night and look down into it). A top-level scene child: the floating origin moves it.
 */

const VERT = /* glsl */ `
varying vec3 vObj;
varying vec3 vW;
varying float vR;
void main() {
  vObj = position;
  vR = length(position.xz);
  vec4 w = modelMatrix * vec4(position, 1.0);
  vW = w.xyz;
  vec4 clip = projectionMatrix * viewMatrix * w;
  clip.z = min(clip.z, clip.w * 0.999999);
  gl_Position = clip;
}
`;

const FRAG = /* glsl */ `
uniform float uHeat;
uniform float uTime;
uniform float uR;
uniform vec3 uSun;
uniform vec3 uSunCol;
uniform vec3 uFogColor;
uniform float uFogFar;
varying vec3 vObj;
varying vec3 vW;
varying float vR;
vec2 lvH2(vec2 p) { return fract(sin(vec2(dot(p, vec2(127.1, 311.7)), dot(p, vec2(269.5, 183.3)))) * 43758.5453); }
vec2 lvCells(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  float f1 = 8.0;
  float f2 = 8.0;
  for (int y = -1; y <= 1; y++) {
    for (int x = -1; x <= 1; x++) {
      vec2 g = vec2(float(x), float(y));
      vec2 o = lvH2(i + g);
      o = 0.5 + 0.45 * sin(uTime * 0.15 + 6.2831 * o);
      float d = length(g + o - f);
      if (d < f1) { f2 = f1; f1 = d; }
      else if (d < f2) { f2 = d; }
    }
  }
  return vec2(f1, f2 - f1);
}
void main() {
  float u = vR / max(1.0, uR);
  vec2 p = vObj.xz / max(1.0, uR) * 7.0;
  vec2 c = lvCells(p);
  vec2 c2 = lvCells(p * 3.1 + 4.0);
  // crust plates grow from the cell centres as it cools; cracks = cell edges
  float edge = 1.0 - smoothstep(0.0, 0.05 + 0.25 * uHeat, c.y);
  float edge2 = 1.0 - smoothstep(0.0, 0.04 + 0.1 * uHeat, c2.y);
  float molten = max(edge, edge2 * 0.6);
  float centre = 1.0 - smoothstep(0.0, 0.85, u);
  float glow = mix(molten * (0.25 + 0.75 * centre), 1.0, uHeat * uHeat * centre) * (0.15 + 0.85 * uHeat) + edge * 0.08;
  float pulse = 0.85 + 0.15 * sin(uTime * 1.7 + c.x * 9.0);
  vec3 lava = mix(vec3(0.9, 0.12, 0.02), vec3(4.6, 1.6, 0.3), clamp(uHeat * 1.3 * centre + edge * 0.3, 0.0, 1.0)) * glow * pulse * 2.2;
  vec3 crust = vec3(0.07, 0.06, 0.055) * (0.4 + 0.6 * max(0.0, uSun.y)) * (uSunCol * 0.6 + 0.25);
  vec3 col = crust + lava;
  float d = length(vW - cameraPosition);
  col = mix(col, uFogColor, clamp(d / max(1.0, uFogFar * 3.0), 0.0, 0.75) * (1.0 - glow * 0.5));
  // the rim blends into the bowl
  float a = 1.0 - smoothstep(0.82, 1.0, u);
  gl_FragColor = vec4(col, a);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
  gl_FragColor.rgb *= a; // premultiply LAST (FR-0021): encode(col * a) is too bright without bloom
}
`;

const RINGS = 12;
const SEGS = 56;

export class LavaCore {
  readonly mesh: THREE.Mesh;
  private readonly geo: THREE.BufferGeometry;
  private readonly mat: THREE.ShaderMaterial;
  private readonly U: Record<string, THREE.IUniform>;
  private age = 0;
  private coolS = 180;
  active = false;

  constructor(private readonly ctx: GameContext) {
    const n = 1 + RINGS * SEGS;
    this.geo = new THREE.BufferGeometry();
    this.geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(n * 3), 3));
    const idx: number[] = [];
    for (let s = 0; s < SEGS; s++) idx.push(0, 1 + ((s + 1) % SEGS), 1 + s);
    for (let r = 1; r < RINGS; r++) {
      for (let s = 0; s < SEGS; s++) {
        const a = 1 + (r - 1) * SEGS + s, b = 1 + (r - 1) * SEGS + ((s + 1) % SEGS);
        const c = a + SEGS, d = b + SEGS;
        idx.push(a, b, d, a, d, c);
      }
    }
    this.geo.setIndex(idx);
    this.U = {
      uHeat: { value: 1 },
      uTime: { value: 0 },
      uR: { value: 900 },
      uSun: GLOBAL_UNIFORMS.uSunDir,
      uSunCol: GLOBAL_UNIFORMS.uSunColor,
      uFogColor: GLOBAL_UNIFORMS.uFogColor,
      uFogFar: GLOBAL_UNIFORMS.uFogFar,
    };
    this.mat = new THREE.ShaderMaterial({
      uniforms: this.U,
      vertexShader: VERT,
      fragmentShader: FRAG,
      transparent: true,
      depthWrite: false,
      blending: THREE.CustomBlending,
      blendEquation: THREE.AddEquation,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneMinusSrcAlphaFactor,
      toneMapped: true,
      fog: false,
    });
    this.mat.name = 'moonfall.lava';
    this.mesh = new THREE.Mesh(this.geo, this.mat);
    this.mesh.name = 'moonfall.lava';
    this.mesh.frustumCulled = false;
    this.mesh.visible = false;
    this.mesh.renderOrder = 1;
    this.mesh.userData.owner = 'moonfall';
  }

  init(): void {
    this.ctx.engine.scene.add(this.mesh);
    warmMaterials(this.ctx, [{ material: this.mat, geometry: this.geo }]);
  }

  /**
   * Lay the disc in the bowl: LOCAL centre (y = the crater floor there), disc radius r, the bowl's radius / depth (its
   * floor rises as depth·(d / craterR)²), cooling time.
   */
  place(x: number, y: number, z: number, r: number, craterR: number, depth: number, coolS: number): void {
    const pos = this.geo.getAttribute('position') as THREE.BufferAttribute;
    const arr = pos.array as Float32Array;
    arr[0] = 0;
    arr[1] = 3;
    arr[2] = 0;
    for (let ri = 1; ri <= RINGS; ri++) {
      const rr = (ri / RINGS) * r;
      const lift = depth * (rr / craterR) * (rr / craterR) + 3 + 0.004 * rr;
      for (let s = 0; s < SEGS; s++) {
        const a = (s / SEGS) * Math.PI * 2;
        const k = (1 + (ri - 1) * SEGS + s) * 3;
        arr[k] = Math.cos(a) * rr;
        arr[k + 1] = lift;
        arr[k + 2] = Math.sin(a) * rr;
      }
    }
    pos.needsUpdate = true;
    this.geo.computeBoundingSphere();
    this.mesh.position.set(x, y, z);
    this.U.uR.value = r;
    this.age = 0;
    this.coolS = Math.max(10, coolS);
    this.U.uHeat.value = 1;
    this.active = true;
    this.mesh.visible = true;
  }

  update(dt: number): void {
    if (!this.active) return;
    this.age += dt;
    // white-hot for a few seconds, a crust closing over `coolS`, then the cracks keep a dim red glow
    this.U.uHeat.value = Math.max(0.08, Math.exp((-this.age / this.coolS) * 2.6));
    this.U.uTime.value = this.age;
  }

  clear(): void {
    this.active = false;
    this.mesh.visible = false;
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.geo.dispose();
    this.mat.dispose();
  }
}

/** The impact white-out (DOM, real time): rise / hold / fall, under the HUD, never in front of menus. */
export class Whiteout {
  private el: HTMLDivElement | null = null;
  private t = -1;
  private rise = 0.1;
  private hold = 0.8;
  private fall = 2;
  private peak = 1;
  private shown = -1;

  init(): void {
    if (typeof document === 'undefined') return;
    const el = document.createElement('div');
    el.id = 'moonfall-whiteout';
    el.setAttribute('aria-hidden', 'true');
    el.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:6;background:#fff6e8;opacity:0;display:none;will-change:opacity';
    document.body.appendChild(el);
    this.el = el;
  }

  flash(peak: number, rise: number, hold: number, fall: number): void {
    this.peak = Math.max(0, Math.min(1, peak));
    this.rise = Math.max(0.01, rise);
    this.hold = Math.max(0, hold);
    this.fall = Math.max(0.05, fall);
    this.t = 0;
  }

  update(realDt: number): void {
    if (this.t < 0) return;
    this.t += realDt;
    const t = this.t;
    let o: number;
    if (t < this.rise) o = t / this.rise;
    else if (t < this.rise + this.hold) o = 1;
    else o = 1 - (t - this.rise - this.hold) / this.fall;
    if (o <= 0) {
      this.t = -1;
      o = 0;
    }
    this.set(o * this.peak);
  }

  private set(o: number): void {
    const el = this.el;
    if (!el) return;
    const q = Math.round(o * 100) / 100;
    if (q === this.shown) return;
    this.shown = q;
    el.style.display = q > 0 ? 'block' : 'none';
    el.style.opacity = String(q);
  }

  clear(): void {
    this.t = -1;
    this.set(0);
  }

  dispose(): void {
    this.el?.remove();
    this.el = null;
  }
}
