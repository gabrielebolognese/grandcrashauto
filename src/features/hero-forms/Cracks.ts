import * as THREE from 'three';

const TEX = 512;

/** Seeded random (deterministic crack pattern, Math.random-free). */
function mulberry(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * The crack canvas: red = the split itself (thin, bright), green = its glow halo (wide, soft). 11 jagged radial
 * fissures from a shattered centre, branching as they run out and thinning to hairlines, plus two broken rings.
 */
function crackTexture(): THREE.Texture {
  const cv = document.createElement('canvas');
  cv.width = cv.height = TEX;
  const g = cv.getContext('2d');
  const tex = new THREE.CanvasTexture(cv);
  if (!g) return tex;
  g.fillStyle = '#000';
  g.fillRect(0, 0, TEX, TEX);
  g.globalCompositeOperation = 'lighter';
  g.lineCap = 'round';
  g.lineJoin = 'round';
  const rnd = mulberry(0x48303421);
  const C = TEX / 2;
  const R = TEX * 0.48;
  const paths: { pts: number[]; w: number }[] = [];
  const crack = (x: number, y: number, ang: number, len: number, w: number, depth: number) => {
    const pts = [x, y];
    let a = ang;
    let px = x;
    let py = y;
    const steps = Math.max(3, Math.round(len / 14));
    for (let i = 0; i < steps; i++) {
      a += (rnd() - 0.5) * 0.7;
      const step = (len / steps) * (0.7 + rnd() * 0.6);
      px += Math.cos(a) * step;
      py += Math.sin(a) * step;
      const dx = px - C, dy = py - C;
      if (dx * dx + dy * dy > R * R) break;
      pts.push(px, py);
      if (depth < 2 && i > 1 && rnd() < 0.22) crack(px, py, a + (rnd() < 0.5 ? -1 : 1) * (0.5 + rnd() * 0.6), len * (0.35 + rnd() * 0.3), w * 0.55, depth + 1);
    }
    paths.push({ pts, w });
  };
  const n = 11;
  for (let i = 0; i < n; i++) {
    const a = (i / n) * Math.PI * 2 + (rnd() - 0.5) * 0.4;
    const r0 = TEX * (0.02 + rnd() * 0.03);
    crack(C + Math.cos(a) * r0, C + Math.sin(a) * r0, a, R * (0.75 + rnd() * 0.3), 5 + rnd() * 3, 0);
  }
  // shattered centre: short random splinters
  for (let i = 0; i < 16; i++) {
    const a = rnd() * Math.PI * 2;
    const r0 = TEX * rnd() * 0.06;
    crack(C + Math.cos(a) * r0, C + Math.sin(a) * r0, a + (rnd() - 0.5) * 1.5, TEX * (0.03 + rnd() * 0.05), 3, 2);
  }
  // two broken rings
  for (const rr of [0.3, 0.62]) {
    let a = rnd() * 6.28;
    while (a < rnd() * 6.28 + 6.28) {
      const seg = 0.25 + rnd() * 0.5;
      const pts: number[] = [];
      for (let k = 0; k <= 6; k++) {
        const t = a + (seg * k) / 6;
        const rad = R * rr * (1 + (rnd() - 0.5) * 0.06);
        pts.push(C + Math.cos(t) * rad, C + Math.sin(t) * rad);
      }
      paths.push({ pts, w: 3 });
      a += seg + 0.2 + rnd() * 0.5;
    }
  }
  const stroke = (color: string, wk: number, blur: number) => {
    g.strokeStyle = color;
    g.shadowColor = color;
    g.shadowBlur = blur;
    for (const p of paths) {
      g.lineWidth = Math.max(1, p.w * wk);
      g.beginPath();
      g.moveTo(p.pts[0], p.pts[1]);
      for (let i = 2; i < p.pts.length; i += 2) g.lineTo(p.pts[i], p.pts[i + 1]);
      g.stroke();
    }
  };
  stroke('rgba(0,255,0,0.55)', 4.5, 18);
  stroke('rgba(255,0,0,1)', 0.9, 0);
  tex.colorSpace = THREE.NoColorSpace;
  tex.anisotropy = 4;
  tex.needsUpdate = true;
  return tex;
}

/**
 * H04 · the street splits under him: ONE ground quad with the crack texture (a top-level scene child: the floating
 * origin moves it). The fissures race out from his feet (`grow`), glow hot in the aura colour while he transforms,
 * flash at the burst, cool over `glowS` and leave dark scars that fade over `fadeS`. +1 draw call while visible.
 */
export class Cracks {
  readonly mesh: THREE.Mesh;
  readonly material: THREE.ShaderMaterial;
  private readonly u = {
    uMap: { value: null as THREE.Texture | null },
    uColor: { value: new THREE.Color(1, 0.8, 0.3) },
    uGrow: { value: 0 },
    uGlow: { value: 0 },
    uDark: { value: 0 },
  };
  private t = -1;
  private grow = 0.6;
  private glowS = 6;
  private fadeS = 4;
  private hot = true;
  private flashK = 0;
  private coolT = 0;

  constructor() {
    this.u.uMap.value = crackTexture();
    this.material = new THREE.ShaderMaterial({
      uniforms: this.u,
      vertexShader: /* glsl */ `
        varying vec2 vUv;
        void main() {
          vUv = uv;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }`,
      fragmentShader: /* glsl */ `
        uniform sampler2D uMap;
        uniform vec3 uColor;
        uniform float uGrow;
        uniform float uGlow;
        uniform float uDark;
        varying vec2 vUv;
        void main() {
          vec2 d = vUv * 2.0 - 1.0;
          float r = length(d);
          if (r > 1.0) discard;
          vec4 m = texture2D(uMap, vUv);
          float reveal = 1.0 - smoothstep(uGrow - 0.1, uGrow, r);
          float core = m.r * reveal;
          float halo = m.g * reveal;
          float edge = 1.0 - smoothstep(0.82, 1.0, r);
          // premultiplied: the split darkens the street, the hot core and its halo add light (bloom)
          vec3 col = uColor * (core * 3.2 + halo * 0.8) * uGlow;
          float a = clamp(core * max(uDark, min(1.0, uGlow)) + halo * 0.18 * min(1.0, uGlow), 0.0, 1.0) * edge;
          gl_FragColor = vec4(col * edge, a);
          #include <tonemapping_fragment>
          #include <colorspace_fragment>
        }`,
      transparent: true,
      premultipliedAlpha: true,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -4,
      polygonOffsetUnits: -4,
      fog: false,
    });
    const geo = new THREE.PlaneGeometry(2, 2).rotateX(-Math.PI / 2);
    this.mesh = new THREE.Mesh(geo, this.material);
    this.mesh.name = 'heroForms-cracks';
    this.mesh.visible = false;
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 1;
    this.mesh.userData.owner = 'heroForms';
  }

  /** Split the street at `at` (LOCAL ground point) out to radius r (m) in the aura colour (sRGB hex × glow). */
  start(at: THREE.Vector3, r: number, hex: number, glow: number, glowS: number, fadeS: number): void {
    this.mesh.position.set(at.x, at.y + 0.04, at.z);
    this.mesh.scale.set(r, 1, r);
    this.mesh.rotation.y = Math.random() * Math.PI * 2;
    this.mesh.updateMatrixWorld();
    this.u.uColor.value.setHex(hex).multiplyScalar(glow);
    this.t = 0;
    this.grow = 0.55;
    this.glowS = glowS;
    this.fadeS = fadeS;
    this.hot = true;
    this.flashK = 0;
    this.coolT = 0;
    this.mesh.visible = true;
  }

  /** The burst: a white-hot flash, then the cooling starts. */
  flash(): void {
    if (this.t < 0) return;
    this.hot = false;
    this.flashK = 1;
    this.coolT = 0;
  }

  /** realDt: the cracks run on real time (the transformation is a slow-mo). */
  update(realDt: number): void {
    if (this.t < 0) return;
    this.t += realDt;
    const u = this.u;
    u.uGrow.value = Math.min(1.12, (this.t / this.grow) * 1.12);
    if (this.hot) {
      // pulsing with the gathering ki
      u.uGlow.value = Math.min(1, this.t / 0.3) * (0.75 + 0.25 * Math.sin(this.t * 17));
      u.uDark.value = 1;
      return;
    }
    this.coolT += realDt;
    this.flashK = Math.max(0, this.flashK - realDt * 2.5);
    const cool = Math.max(0, 1 - this.coolT / Math.max(0.1, this.glowS));
    u.uGlow.value = cool * cool + this.flashK * 1.5;
    const fade = this.coolT - this.glowS;
    u.uDark.value = fade <= 0 ? 1 : Math.max(0, 1 - fade / Math.max(0.1, this.fadeS));
    if (fade > this.fadeS) this.hide();
  }

  hide(): void {
    this.t = -1;
    this.mesh.visible = false;
  }

  get visible(): boolean {
    return this.mesh.visible;
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.mesh.geometry.dispose();
    this.material.dispose();
    this.u.uMap.value?.dispose();
  }
}
