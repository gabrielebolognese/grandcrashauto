import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { warmMaterials } from '../../core/warm';

const VERT = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = position.xy * 0.5 + 0.5;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}
`;

// Multiplier blend (out = dst × src.rgb + src.rgb × src.a): a cold, crisp high-speed-camera frame: blue-steel tint,
// a fine millimetre grid with bolder 10-line marks, a centre cross, corner brackets and a soft vignette.
const FRAG = /* glsl */ `
uniform float uK;
uniform vec2 uRes;
uniform float uFlash;
varying vec2 vUv;
void main() {
  vec2 px = vUv * uRes;
  float cell = max(10.0, uRes.y / 54.0);
  vec2 g = px / cell;
  float fine = max(step(fract(g.x), 1.2 / cell), step(fract(g.y), 1.2 / cell));
  vec2 g10 = px / (cell * 10.0);
  float bold = max(step(fract(g10.x), 2.0 / (cell * 10.0)), step(fract(g10.y), 2.0 / (cell * 10.0)));
  vec2 p = vUv - 0.5;
  float crs = (abs(p.x) < 0.0012 * uRes.y / uRes.x * 2.0 && abs(p.y) < 0.03) || (abs(p.y) < 0.0012 && abs(p.x) < 0.03 * uRes.y / uRes.x) ? 1.0 : 0.0;
  vec2 q = abs(p) * 2.0;
  float br = (q.x > 0.9 && q.x < 0.94 && q.y > 0.78 && q.y < 0.92) || (q.y > 0.88 && q.y < 0.92 && q.x > 0.8 && q.x < 0.94) ? 1.0 : 0.0;
  float vig = smoothstep(0.35, 0.85, length(p * vec2(uRes.x / uRes.y, 1.0)) * 0.9);
  vec3 tint = vec3(0.86, 0.95, 1.08);
  vec3 mul = mix(vec3(1.0), tint * (1.0 - vig * 0.35) * (1.0 - fine * 0.16 - bold * 0.22), uK);
  float add = (crs * 0.5 + br * 0.6) * uK + uFlash;
  gl_FragColor = vec4(mul, add);
}
`;

/**
 * T6-N02 · the high-speed camera look: one full-screen quad (hidden, never removed, 1 draw while on) + a DOM layer
 * (`keep`: survives cinematic mode) with the frame counter "12 000 fps", the timecode and the camera name, plus the
 * 3-2-1 countdown. The timecode counts GAME time since the gate (real 2 s of hold = 0.06 s of test).
 */
export class Grade {
  private mesh: THREE.Mesh | null = null;
  private mat: THREE.ShaderMaterial | null = null;
  private k = 0;
  private want = 0;
  private flash = 0;
  enabled = true;
  private root: HTMLDivElement | null = null;
  private fps: HTMLDivElement | null = null;
  private tc: HTMLDivElement | null = null;
  private cam: HTMLDivElement | null = null;
  private count: HTMLDivElement | null = null;
  private lastTc = '';
  private lastCount = '';
  private countT = 0;

  constructor(private ctx: GameContext) {}

  init(): void {
    this.mat = new THREE.ShaderMaterial({
      vertexShader: VERT,
      fragmentShader: FRAG,
      uniforms: { uK: { value: 0 }, uRes: { value: new THREE.Vector2(1280, 720) }, uFlash: { value: 0 } },
      transparent: true,
      depthTest: false,
      depthWrite: false,
      fog: false,
      toneMapped: false,
      blending: THREE.CustomBlending,
      blendEquation: THREE.AddEquation,
      blendSrc: THREE.SrcAlphaFactor,
      blendDst: THREE.SrcColorFactor,
      blendSrcAlpha: THREE.ZeroFactor,
      blendDstAlpha: THREE.OneFactor,
    });
    const m = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.mat);
    m.name = 'crashlab.grade';
    m.frustumCulled = false;
    m.renderOrder = 10001;
    m.visible = false;
    m.userData.noOriginShift = true;
    m.userData.owner = 'crashlab';
    this.mesh = m;
    this.ctx.engine.scene.add(m);
    warmMaterials(this.ctx, [{ material: this.mat }]);
    // DOM
    const host = document.getElementById('ui-root') ?? document.body;
    const root = document.createElement('div');
    root.className = 'keep crashlab-hs';
    root.style.cssText = 'position:absolute;inset:0;pointer-events:none;z-index:40;display:none;font:600 13px/1.2 ui-monospace,Menlo,Consolas,monospace;color:#eaf6ff;text-shadow:0 1px 2px #000a;letter-spacing:.06em';
    const mk = (css: string) => {
      const d = document.createElement('div');
      d.style.cssText = 'position:absolute;' + css;
      root.appendChild(d);
      return d;
    };
    this.cam = mk('left:4.5%;top:9%;');
    this.fps = mk('right:4.5%;top:9%;text-align:right;font-size:15px;');
    this.tc = mk('left:4.5%;bottom:10%;font-size:16px;');
    mk('right:4.5%;bottom:10%;text-align:right;opacity:.8').textContent = 'CRASH LAB · HS-12K';
    this.fps.innerHTML = '<span style="color:#ff4a3a">●</span> 12 000 fps';
    host.appendChild(root);
    this.root = root;
    const c = document.createElement('div');
    c.className = 'keep crashlab-count';
    c.style.cssText = 'position:absolute;left:50%;top:38%;transform:translate(-50%,-50%);pointer-events:none;z-index:41;display:none;font:800 min(22vw,140px)/1 system-ui,sans-serif;color:#ffe39a;-webkit-text-stroke:3px #1d1e22;text-shadow:0 6px 24px #000a';
    host.appendChild(c);
    this.count = c;
  }

  /** On / off (eased). */
  set(on: boolean): void {
    this.want = on && this.enabled ? 1 : 0;
    if (this.root) this.root.style.display = on && this.enabled ? 'block' : 'none';
    if (on) this.flash = 0.5;
  }

  setCam(name: string): void {
    if (this.cam) this.cam.textContent = `REC  CAM ${name}`;
  }

  /** Test clock (game s since the gate). */
  setTime(t: number): void {
    if (!this.tc) return;
    const frame = Math.max(0, Math.floor(t * 12000));
    const s = `T+${t.toFixed(4)} s   FRAME ${String(frame).padStart(5, '0')}`;
    if (s !== this.lastTc) this.tc.textContent = this.lastTc = s;
  }

  /** Big countdown text ('' hides it). */
  setCount(t: string): void {
    if (!this.count || t === this.lastCount) return;
    this.lastCount = t;
    this.count.style.display = t ? 'block' : 'none';
    this.count.textContent = t;
    this.countT = 0;
    this.count.style.transform = 'translate(-50%,-50%) scale(1.35)';
  }

  update(rdt: number): void {
    if (this.count && this.lastCount) {
      this.countT += rdt;
      const s = 1 + 0.35 * Math.exp(-this.countT * 9);
      this.count.style.transform = `translate(-50%,-50%) scale(${s.toFixed(3)})`;
    }
    const m = this.mesh;
    const mat = this.mat;
    if (!m || !mat) return;
    this.k += (this.want - this.k) * (1 - Math.exp(-rdt * (this.want > this.k ? 14 : 5)));
    if (this.k < 0.003 && this.want === 0) this.k = 0;
    this.flash = Math.max(0, this.flash - rdt * 2.5);
    const u = mat.uniforms;
    u.uK.value = this.k;
    u.uFlash.value = this.flash * this.k;
    const { width, height } = this.ctx.engine.size;
    (u.uRes.value as THREE.Vector2).set(Math.max(1, width), Math.max(1, height));
    m.visible = this.k > 0.003;
  }

  dispose(): void {
    this.mesh?.removeFromParent();
    this.mesh?.geometry.dispose();
    // the material stays (its program may be shared: warm rule)
    this.mesh = null;
    this.root?.remove();
    this.count?.remove();
    this.root = this.count = null;
  }
}
