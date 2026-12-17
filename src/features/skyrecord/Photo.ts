import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { reportError } from '../../core/debugOverlay';

const VERT = /* glsl */ `
uniform vec4 uRect;  // centre xy (NDC), card w h (NDC y units)
uniform float uRot;
uniform float uAsp;
varying vec2 vUv;
void main() {
  vec2 p = position.xy * uRect.zw * 0.5;
  float c = cos(uRot), s = sin(uRot);
  p = vec2(c * p.x - s * p.y, s * p.x + c * p.y);
  p.x /= uAsp;
  gl_Position = vec4(p + uRect.xy, 0.0, 1.0);
  vUv = uv;
}
`;

const FRAG = /* glsl */ `
uniform sampler2D uImg;
uniform sampler2D uCap;
uniform vec4 uCard; // W, H, margin, image height
uniform float uWi;
uniform float uDev;
varying vec2 vUv;
float h21(vec2 p) { p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }
vec3 toLin(vec3 c) { return mix(c / 12.92, pow((c + 0.055) / 1.055, vec3(2.4)), step(0.04045, c)); }
void main() {
  float W = uCard.x, H = uCard.y, m = uCard.z, Hi = uCard.w;
  float px = vUv.x * W;
  float py = (1.0 - vUv.y) * H;
  vec3 paper = vec3(0.975, 0.96, 0.925) * (0.97 + 0.03 * h21(vUv * 512.0));
  vec3 col = paper;
  if (px > m && px < m + uWi && py > m && py < m + Hi) {
    vec2 iuv = vec2((px - m) / uWi, 1.0 - (py - m) / Hi);
    vec3 c = toLin(texture2D(uImg, iuv).rgb);
    // print look: warm, lifted blacks, vignette, grain; develops from a pale flash
    c = c * vec3(1.06, 1.0, 0.88) + vec3(0.018, 0.014, 0.01);
    float v = length(iuv - 0.5) * 1.35;
    c *= 1.0 - 0.42 * pow(v, 2.6);
    c += (h21(iuv * 900.0 + uDev) - 0.5) * 0.03;
    col = mix(vec3(0.95), c, uDev);
  } else if (py > m + Hi) {
    vec2 cuv = vec2(px / W, 1.0 - (py - m - Hi) / (H - m - Hi));
    float ink = texture2D(uCap, cuv).a;
    col = mix(paper, vec3(0.13, 0.13, 0.19), ink * 0.92);
  }
  // card edge shade
  float e = min(min(px, W - px), min(py, H - py));
  col *= 0.9 + 0.1 * smoothstep(0.0, 0.012, e);
  gl_FragColor = vec4(col, 1.0);
  #include <colorspace_fragment>
}
`;

/**
 * T8-N09 surprise · THE SKY PHOTOGRAPH. take() copies the very next finished frame (after bloom / grading: what you
 * saw) once with copyFramebufferToTexture, then for `holdS` real seconds the world freezes (holdTimeScale 0) under a
 * printed photo: paper border, caption, vignette, grain, the white-flash shutter; then the print tilts and drops away
 * and real time comes back. Drawn as a WebGL overlay pass inside engine.render (filmable, not DOM); 1–2 draws only
 * while it shows. engine.render is wrapped once (an instance property, removed on dispose like G15's Grade).
 */
export class SkyPhoto {
  private fb: THREE.FramebufferTexture | null = null;
  private readonly size = new THREE.Vector2();
  private readonly scene = new THREE.Scene();
  private readonly cam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  private readonly mat: THREE.ShaderMaterial;
  private readonly flashMat: THREE.MeshBasicMaterial;
  private readonly card: THREE.Mesh;
  private readonly flash: THREE.Mesh;
  private readonly capCanvas: HTMLCanvasElement;
  private readonly capTex: THREE.CanvasTexture;
  private patched: ((dt?: number) => void) | null = null;
  private failed = false;
  /** idle → capture (next render copies) → hold → out → idle. */
  state: 'idle' | 'capture' | 'hold' | 'out' = 'idle';
  private t0 = 0;
  private holdS = 0.9;
  taken = 0;

  constructor(private ctx: GameContext) {
    this.mat = new THREE.ShaderMaterial({
      name: 'skyrecord-photo',
      uniforms: {
        uImg: { value: null }, uCap: { value: null }, uRect: { value: new THREE.Vector4(0, 0, 1.5, 1.5) },
        uRot: { value: 0 }, uAsp: { value: 1 }, uCard: { value: new THREE.Vector4(1, 1, 0.05, 0.8) }, uWi: { value: 1 }, uDev: { value: 0 },
      },
      vertexShader: VERT,
      fragmentShader: FRAG,
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
    });
    const quad = new THREE.PlaneGeometry(2, 2);
    this.card = new THREE.Mesh(quad, this.mat);
    this.card.frustumCulled = false;
    this.flashMat = new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0, depthTest: false, depthWrite: false, toneMapped: false });
    this.flash = new THREE.Mesh(quad, this.flashMat);
    this.flash.frustumCulled = false;
    this.flash.renderOrder = 2;
    this.scene.add(this.card, this.flash);
    this.capCanvas = document.createElement('canvas');
    this.capCanvas.width = 1024;
    this.capCanvas.height = 192;
    this.capTex = new THREE.CanvasTexture(this.capCanvas);
    this.mat.uniforms.uCap.value = this.capTex;
  }

  get busy(): boolean {
    return this.state !== 'idle';
  }

  /** Arm: the next rendered frame becomes the photo. */
  take(title: string, line: string, holdS: number): boolean {
    if (this.failed || this.state !== 'idle') return false;
    this.install();
    this.holdS = holdS;
    const g = this.capCanvas.getContext('2d');
    if (g) {
      g.clearRect(0, 0, 1024, 192);
      g.fillStyle = '#000';
      g.textAlign = 'center';
      g.textBaseline = 'middle';
      g.font = "700 64px 'Trebuchet MS', 'Segoe UI', sans-serif";
      g.fillText(title, 512, 70);
      g.font = "italic 400 38px Georgia, 'Times New Roman', serif";
      g.fillText(line, 512, 140);
    }
    this.capTex.needsUpdate = true;
    this.state = 'capture';
    this.taken++;
    return true;
  }

  private install(): void {
    if (this.patched) return;
    const engine = this.ctx.engine;
    const orig = engine.render;
    const fn = (dt?: number): void => {
      orig.call(engine, dt);
      if (this.state !== 'idle') this.after();
    };
    (engine as unknown as { render: (dt?: number) => void }).render = fn;
    this.patched = fn;
  }

  private after(): void {
    const r = this.ctx.engine.renderer;
    try {
      r.setRenderTarget(null);
      if (this.state === 'capture') {
        r.getDrawingBufferSize(this.size);
        const w = Math.max(1, this.size.x | 0), h = Math.max(1, this.size.y | 0);
        if (!this.fb || this.fb.image.width !== w || this.fb.image.height !== h) {
          this.fb?.dispose();
          this.fb = new THREE.FramebufferTexture(w, h);
          this.fb.minFilter = THREE.LinearFilter;
          this.fb.magFilter = THREE.LinearFilter;
        }
        r.copyFramebufferToTexture(this.fb);
        this.mat.uniforms.uImg.value = this.fb;
        this.state = 'hold';
        this.t0 = performance.now() / 1000;
        this.ctx.game.holdTimeScale('skyrecord.photo', 0);
      }
      this.pose(r);
      const auto = r.autoClear;
      r.autoClear = false;
      r.render(this.scene, this.cam);
      r.autoClear = auto;
    } catch (err) {
      this.failed = true;
      this.state = 'idle';
      this.ctx.game.holdTimeScale('skyrecord.photo', null);
      reportError('[skyrecord] photo pass failed (photos off)', err);
    }
  }

  /** Card layout + animation for this frame. */
  private pose(r: THREE.WebGLRenderer): void {
    r.getDrawingBufferSize(this.size);
    const A = this.size.x / Math.max(1, this.size.y);
    const t = performance.now() / 1000 - this.t0;
    const u = this.mat.uniforms;
    // card: image keeps the screen aspect; H in NDC-y units
    const H = 1.45;
    const m = H * 0.045;
    const Hi = H * 0.76;
    const Wi = Hi * A;
    const W = Wi + 2 * m;
    let scale = 1, cx = 0, cy = 0.02, rot = -0.035;
    const hold = this.holdS;
    // in: from full-screen (the frame itself) settling into the print in 0.22 s
    const kin = Math.min(1, t / 0.22);
    const e = 1 - (1 - kin) * (1 - kin);
    scale = 2 / H + (1 - 2 / H) * e;
    rot *= e;
    if (t > hold) {
      // out: tilt and drop away in 0.6 s
      const k = Math.min(1, (t - hold) / 0.6);
      const k2 = k * k;
      cy -= 2.4 * k2;
      cx += 0.25 * k2;
      rot -= 0.5 * k2;
      scale *= 1 - 0.25 * k;
      if (this.state === 'hold') {
        this.state = 'out';
        this.ctx.game.holdTimeScale('skyrecord.photo', null);
      }
      if (k >= 1) this.state = 'idle';
    }
    // fit the card on screen (portrait phones)
    const fit = Math.min(1, (1.9 * A) / W);
    u.uRect.value.set(cx, cy, W * scale * fit, H * scale * fit);
    u.uRot.value = rot;
    u.uAsp.value = A;
    u.uCard.value.set(W, H, m, Hi);
    u.uWi.value = Wi;
    u.uDev.value = Math.min(1, 0.35 + t / 0.5);
    this.flashMat.opacity = Math.max(0, 1 - t / 0.28);
    this.flash.visible = this.flashMat.opacity > 0.01;
  }

  /** Safety: real-time watchdog (the hold never outlives 3 s even if frames stop rendering the overlay). */
  update(): void {
    if (this.state === 'hold' && performance.now() / 1000 - this.t0 > this.holdS + 3) {
      this.state = 'idle';
      this.ctx.game.holdTimeScale('skyrecord.photo', null);
    }
  }

  dispose(): void {
    const engine = this.ctx.engine as unknown as { render: unknown };
    if (this.patched && engine.render === this.patched) delete (engine as { render?: unknown }).render;
    this.patched = null;
    if (this.state === 'hold') this.ctx.game.holdTimeScale('skyrecord.photo', null);
    this.state = 'idle';
    this.fb?.dispose();
    this.capTex.dispose();
    this.mat.dispose();
    this.flashMat.dispose();
    this.card.geometry.dispose();
  }
}
