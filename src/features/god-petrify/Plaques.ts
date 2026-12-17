import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';

/**
 * T2-N13 · statue plaques: ONE canvas atlas (2 × 4 slots of 512 × 128) + ONE instanced billboard draw. Each slot holds
 * a group's title ("Jumbo & 12 cars, in glass") and its clock time; drawn only within `range` (alpha by distance).
 * Positions are LOCAL and rewritten each frame from the groups (noOriginShift).
 */

export const PLAQUE_SLOTS = 8;
const W = 1024;
const H = 512;
const SW = 512;
const SH = 128;

export class Plaques {
  private readonly canvas: HTMLCanvasElement;
  private readonly g: CanvasRenderingContext2D | null;
  private readonly tex: THREE.CanvasTexture;
  private readonly mesh: THREE.InstancedMesh;
  private readonly slotAttr: THREE.InstancedBufferAttribute;
  private readonly mat: THREE.ShaderMaterial;
  private readonly geo: THREE.BufferGeometry;
  private readonly m = new THREE.Matrix4();
  private n = 0;

  constructor(private readonly ctx: GameContext) {
    this.canvas = document.createElement('canvas');
    this.canvas.width = W;
    this.canvas.height = H;
    this.g = this.canvas.getContext('2d');
    this.tex = new THREE.CanvasTexture(this.canvas);
    this.tex.colorSpace = THREE.SRGBColorSpace;
    this.tex.anisotropy = 4;
    this.geo = new THREE.PlaneGeometry(1, 1);
    this.slotAttr = new THREE.InstancedBufferAttribute(new Float32Array(PLAQUE_SLOTS), 1);
    this.slotAttr.setUsage(THREE.DynamicDrawUsage);
    this.geo.setAttribute('aSlot', this.slotAttr);
    this.mat = new THREE.ShaderMaterial({
      uniforms: { uMap: { value: this.tex }, uRange: { value: 300 } },
      vertexShader: /* glsl */ `
        attribute float aSlot;
        uniform float uRange;
        varying vec2 vUv; varying float vA;
        void main() {
          vec4 c = modelMatrix * instanceMatrix * vec4(0.0, 0.0, 0.0, 1.0);
          vec4 mv = viewMatrix * c;
          float d = -mv.z;
          float sc = clamp(d * 0.03, 1.2, 9.0);
          mv.xy += position.xy * vec2(4.0, 1.0) * sc;
          gl_Position = projectionMatrix * mv;
          float col = mod(aSlot, 2.0);
          float row = floor(aSlot / 2.0 + 0.01);
          vUv = vec2((col + uv.x) / 2.0, 1.0 - (row + 1.0 - uv.y) / 4.0);
          vA = 1.0 - smoothstep(uRange * 0.75, uRange, d);
        }`,
      fragmentShader: /* glsl */ `
        uniform sampler2D uMap;
        varying vec2 vUv; varying float vA;
        void main() {
          vec4 t = texture2D(uMap, vUv);
          if (t.a * vA < 0.02) discard;
          gl_FragColor = vec4(t.rgb, t.a * vA);
        }`,
      transparent: true,
      depthWrite: false,
    });
    this.mesh = new THREE.InstancedMesh(this.geo, this.mat, PLAQUE_SLOTS);
    this.mesh.count = 0;
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 5;
    this.mesh.name = 'petrify.plaques';
    this.mesh.userData.noOriginShift = true;
    this.mesh.userData.owner = 'petrify';
  }

  init(): void {
    this.ctx.engine.scene.add(this.mesh);
  }

  /** Paint a slot: the title, a second line (time · objects), the material accent colour. */
  paint(slot: number, title: string, line: string, accent: string): void {
    const g = this.g;
    if (!g || slot < 0 || slot >= PLAQUE_SLOTS) return;
    const x = (slot % 2) * SW;
    const y = Math.floor(slot / 2) * SH;
    g.clearRect(x, y, SW, SH);
    // plaque: dark bronze with a bright rim
    g.fillStyle = 'rgba(34,28,40,0.86)';
    roundRect(g, x + 6, y + 10, SW - 12, SH - 20, 18);
    g.fill();
    g.lineWidth = 4;
    g.strokeStyle = accent;
    g.stroke();
    g.fillStyle = '#fff4e0';
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    let size = 40;
    g.font = `700 ${size}px Georgia, 'Times New Roman', serif`;
    while (g.measureText(title).width > SW - 48 && size > 18) {
      size -= 2;
      g.font = `700 ${size}px Georgia, 'Times New Roman', serif`;
    }
    g.fillText(title, x + SW / 2, y + SH * 0.42);
    g.font = `500 22px system-ui, sans-serif`;
    g.fillStyle = accent;
    g.fillText(line, x + SW / 2, y + SH * 0.74);
    this.tex.needsUpdate = true;
  }

  begin(): void {
    this.n = 0;
  }

  /** One plaque this frame at a LOCAL point. */
  put(slot: number, x: number, y: number, z: number): void {
    if (this.n >= PLAQUE_SLOTS) return;
    const i = this.n++;
    this.m.makeTranslation(x, y, z);
    this.mesh.setMatrixAt(i, this.m);
    this.slotAttr.setX(i, slot);
  }

  end(range: number): void {
    this.mesh.count = this.n;
    this.mat.uniforms.uRange.value = range;
    if (this.n) {
      this.mesh.instanceMatrix.needsUpdate = true;
      this.slotAttr.needsUpdate = true;
    }
  }

  get material(): THREE.Material {
    return this.mat;
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.mesh.dispose();
    this.geo.dispose();
    this.mat.dispose();
    this.tex.dispose();
  }
}

function roundRect(g: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  g.beginPath();
  g.moveTo(x + r, y);
  g.lineTo(x + w - r, y);
  g.quadraticCurveTo(x + w, y, x + w, y + r);
  g.lineTo(x + w, y + h - r);
  g.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  g.lineTo(x + r, y + h);
  g.quadraticCurveTo(x, y + h, x, y + h - r);
  g.lineTo(x, y + r);
  g.quadraticCurveTo(x, y, x + r, y);
  g.closePath();
}
