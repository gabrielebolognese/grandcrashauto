import * as THREE from 'three';
import { setUpdateRange } from '../../core/nogc';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import { ED } from './config';

const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();
const _c = new THREE.Color();
const UP = new THREE.Vector3(0, 1, 0);

/** Box colours (index into PALETTE): placed (faint), selected, cursor ghost, effect marker, missing, start, start arrow. */
export const BOX = { placed: 0, selected: 1, cursor: 2, effect: 3, missing: 4, start: 5, live: 6, cursorBad: 7 } as const;
const PALETTE = [0xbfe6ff, 0x5cf2ff, 0xfff4e0, 0xffa14a, 0xff4a4a, 0x6cff9a, 0x9ee0c8, 0xff7a6b];
const ALPHA = [0.22, 1, 0.75, 0.9, 0.9, 1, 0.12, 0.75];

/**
 * G06 · The editor's own drawing: ONE instanced box draw for every outline (placed objects faint, the selection bright,
 * the cursor ghost, effect markers, missing types, the start marker + its arrow), ONE grid quad around the cursor and
 * ONE ghost-trail ribbon of the last PLAY. All three are top-level scene children (the floating origin moves them).
 */
export class Overlay {
  readonly boxes: THREE.InstancedMesh;
  private readonly boxMat: THREE.ShaderMaterial;
  private readonly kind: THREE.InstancedBufferAttribute;
  readonly grid: THREE.Mesh;
  private readonly gridMat: THREE.ShaderMaterial;
  readonly ghost: THREE.Mesh;
  private readonly ghostGeo: THREE.BufferGeometry;
  private readonly ghostMat: THREE.ShaderMaterial;
  private readonly ghostPos: Float32Array;
  private readonly ghostA: Float32Array;
  readonly cap: number;
  private n = 1; // index 0 = the cursor ghost
  private time = 0;

  constructor(private readonly ctx: GameContext) {
    this.cap = Math.max(64, ED.capDesktop + 96);
    // ── boxes ──
    const geo = new THREE.BoxGeometry(1, 1, 1);
    this.kind = new THREE.InstancedBufferAttribute(new Float32Array(this.cap), 1);
    this.kind.setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('iKind', this.kind);
    const pal = PALETTE.map((c) => new THREE.Color(c));
    this.boxMat = new THREE.ShaderMaterial({
      uniforms: { uPal: { value: pal }, uAlpha: { value: ALPHA }, uTime: { value: 0 } },
      vertexShader: /* glsl */ `
        attribute float iKind;
        varying vec3 vP;
        varying vec3 vS;
        varying float vK;
        void main() {
          vP = position;
          vK = iKind;
          vS = vec3(length(instanceMatrix[0].xyz), length(instanceMatrix[1].xyz), length(instanceMatrix[2].xyz));
          gl_Position = projectionMatrix * modelViewMatrix * instanceMatrix * vec4(position, 1.0);
        }`,
      fragmentShader: /* glsl */ `
        uniform vec3 uPal[8];
        uniform float uAlpha[8];
        uniform float uTime;
        varying vec3 vP;
        varying vec3 vS;
        varying float vK;
        void main() {
          int k = int(vK + 0.5);
          vec3 d = (0.5 - abs(vP)) * vS; // metres to each face pair
          float w = clamp(0.012 * max(max(vS.x, vS.y), vS.z), 0.03, 0.25);
          float ex = step(d.x, w), ey = step(d.y, w), ez = step(d.z, w);
          float edge = step(1.5, ex + ey + ez);
          vec3 col = uPal[0];
          float a = uAlpha[0];
          for (int i = 1; i < 8; i++) if (i == k) { col = uPal[i]; a = uAlpha[i]; }
          float fill = k == 1 ? 0.10 + 0.05 * sin(uTime * 5.0) : (k == 2 || k == 7 ? 0.12 : (k == 6 ? 0.0 : 0.04));
          float alpha = edge > 0.5 ? a : fill;
          if (alpha < 0.01) discard;
          gl_FragColor = vec4(col, alpha);
        }`,
      transparent: true,
      depthWrite: false,
      depthTest: false,
      side: THREE.DoubleSide,
    });
    const boxes = new THREE.InstancedMesh(geo, this.boxMat, this.cap);
    boxes.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    boxes.frustumCulled = false;
    boxes.count = 0;
    boxes.renderOrder = 20;
    boxes.visible = false;
    boxes.name = 'editor-boxes';
    boxes.userData.owner = 'editor';
    boxes.userData.noOriginShift = true; // rebuilt from LOCAL data after every shift
    this.boxes = boxes;
    // ── grid ──
    this.gridMat = new THREE.ShaderMaterial({
      uniforms: {
        uStep: { value: 1 },
        uOrigin: { value: new THREE.Vector2() },
        uRadius: { value: 60 },
        uColor: { value: new THREE.Color(0xfff4e0) },
        uOn: { value: 1 },
      },
      vertexShader: /* glsl */ `
        varying vec2 vW;
        varying vec2 vL;
        void main() {
          vec4 wp = modelMatrix * vec4(position, 1.0);
          vW = wp.xz;
          vL = position.xz;
          gl_Position = projectionMatrix * viewMatrix * wp;
        }`,
      fragmentShader: /* glsl */ `
        uniform float uStep;
        uniform vec2 uOrigin;
        uniform float uRadius;
        uniform vec3 uColor;
        uniform float uOn;
        varying vec2 vW;
        varying vec2 vL;
        float lines(vec2 p, float s) {
          vec2 g = abs(fract(p / s - 0.5) - 0.5) * s;
          vec2 fw = fwidth(p);
          vec2 l = 1.0 - smoothstep(vec2(0.0), fw * 1.2, g);
          return max(l.x, l.y);
        }
        void main() {
          vec2 p = vW - uOrigin;
          float r = length(vL) * 2.0; // 0 at the centre, 1 at the edge
          float fade = 1.0 - smoothstep(0.35, 1.0, r);
          float minor = lines(p, uStep) * 0.35 * uOn;
          float major = lines(p, uStep * 5.0) * 0.75;
          float a = max(minor, major) * fade;
          float dot = (1.0 - smoothstep(0.0, 0.03, r)) * 0.8;
          a = max(a, dot);
          if (a < 0.01) discard;
          gl_FragColor = vec4(uColor, a * 0.8);
        }`,
      transparent: true,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
    });
    const gg = new THREE.PlaneGeometry(1, 1);
    gg.rotateX(-Math.PI / 2); // flat: position.xz in [-0.5, 0.5] = the radial fade
    this.grid = new THREE.Mesh(gg, this.gridMat);
    this.grid.frustumCulled = false;
    this.grid.renderOrder = 4;
    this.grid.visible = false;
    this.grid.name = 'editor-grid';
    this.grid.userData.owner = 'editor';
    this.grid.userData.noOriginShift = true; // placed at the cursor every frame
    // ── ghost trail ──
    const gn = Math.max(8, ED.ghostMax);
    this.ghostPos = new Float32Array(gn * 2 * 3);
    this.ghostA = new Float32Array(gn * 2);
    this.ghostGeo = new THREE.BufferGeometry();
    this.ghostGeo.setAttribute('position', new THREE.BufferAttribute(this.ghostPos, 3));
    this.ghostGeo.setAttribute('aA', new THREE.BufferAttribute(this.ghostA, 1));
    const idx: number[] = [];
    for (let i = 0; i < gn - 1; i++) {
      const a = i * 2;
      idx.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
    }
    this.ghostGeo.setIndex(idx);
    this.ghostGeo.setDrawRange(0, 0);
    this.ghostMat = new THREE.ShaderMaterial({
      uniforms: { uTime: { value: 0 }, uColor: { value: new THREE.Color(0x8fe8ff) } },
      vertexShader: /* glsl */ `
        attribute float aA;
        varying float vA;
        void main() {
          vA = aA;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }`,
      fragmentShader: /* glsl */ `
        uniform float uTime;
        uniform vec3 uColor;
        varying float vA;
        void main() {
          float pulse = 0.75 + 0.25 * sin(vA * 40.0 - uTime * 6.0);
          float a = vA * pulse;
          if (a < 0.01) discard;
          gl_FragColor = vec4(uColor * (0.6 + vA), a * 0.7);
        }`,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
    });
    this.ghost = new THREE.Mesh(this.ghostGeo, this.ghostMat);
    this.ghost.frustumCulled = false;
    this.ghost.renderOrder = 6;
    this.ghost.visible = false;
    this.ghost.name = 'editor-ghost';
    this.ghost.userData.owner = 'editor';
    // positions are LOCAL when built: the core origin shift moves the mesh with the world
  }

  init(): void {
    const scene = this.ctx.engine.scene;
    scene.add(this.boxes, this.grid, this.ghost);
    try {
      warmMaterials(this.ctx, [
        { material: this.boxMat, instanced: true, geometry: this.boxes.geometry },
        { material: this.gridMat, geometry: this.grid.geometry },
        { material: this.ghostMat, geometry: this.ghostGeo },
      ]);
    } catch {
      /* best effort */
    }
  }

  setVisible(on: boolean): void {
    this.boxes.visible = on && this.boxes.count > 0;
    this.grid.visible = on;
  }

  tick(realDt: number): void {
    this.time += realDt;
    this.boxMat.uniforms.uTime.value = this.time;
    this.ghostMat.uniforms.uTime.value = this.time;
  }

  // ───────────────────────────── boxes ─────────────────────────────
  /** Start a rebuild of the outlines (index 0 stays the cursor). */
  begin(): void {
    this.n = 1;
  }

  /** Add one outline: centre (LOCAL), half extents, yaw, kind. */
  add(x: number, y: number, z: number, hx: number, hy: number, hz: number, yaw: number, kind: number, grow = 0.04): void {
    if (this.n >= this.cap) return;
    const i = this.n++;
    _q.setFromAxisAngle(UP, yaw);
    _s.set(hx * 2 * (1 + grow) + 0.06, hy * 2 * (1 + grow) + 0.06, hz * 2 * (1 + grow) + 0.06);
    _m.compose(_p.set(x, y, z), _q, _s);
    this.boxes.setMatrixAt(i, _m);
    this.kind.array[i] = kind;
  }

  /** Finish the rebuild: upload what changed. */
  end(): void {
    const n = this.n;
    this.boxes.count = n;
    setUpdateRange(this.boxes.instanceMatrix, n * 16, 0);
    this.boxes.instanceMatrix.needsUpdate = true;
    setUpdateRange(this.kind, n, 0);
    this.kind.needsUpdate = true;
  }

  /** The cursor ghost (index 0): hidden when kind < 0. */
  cursor(x: number, y: number, z: number, hx: number, hy: number, hz: number, yaw: number, kind: number): void {
    if (kind < 0) {
      _m.makeScale(0, 0, 0);
    } else {
      _q.setFromAxisAngle(UP, yaw);
      _m.compose(_p.set(x, y, z), _q, _s.set(hx * 2 + 0.06, hy * 2 + 0.06, hz * 2 + 0.06));
    }
    this.boxes.setMatrixAt(0, _m);
    this.kind.array[0] = Math.max(0, kind);
    if (this.boxes.count < 1) this.boxes.count = 1;
    setUpdateRange(this.boxes.instanceMatrix, 16, 0);
    this.boxes.instanceMatrix.needsUpdate = true;
    setUpdateRange(this.kind, 1, 0);
    this.kind.needsUpdate = true;
  }

  // ───────────────────────────── grid ─────────────────────────────
  placeGrid(x: number, y: number, z: number, step: number, ox: number, oz: number, snapOn: boolean): void {
    const r = Math.max(10, ED.gridRadius) * (step >= 5 ? 2.5 : 1);
    this.grid.position.set(x, y + 0.05, z);
    this.grid.scale.set(r * 2, 1, r * 2);
    const u = this.gridMat.uniforms;
    u.uStep.value = step;
    (u.uOrigin.value as THREE.Vector2).set(ox, oz);
    u.uOn.value = snapOn ? 1 : 0.45;
    (u.uColor.value as THREE.Color).copy(_c.set(snapOn ? 0xfff4e0 : 0xbfe6ff));
  }

  // ───────────────────────────── ghost trail ─────────────────────────────
  /** Build the ribbon from samples (LOCAL x, y, z triples, oldest first). */
  setGhost(pts: Float32Array, n: number): void {
    const cap = this.ghostA.length / 2;
    n = Math.min(n, cap);
    if (n < 2) {
      this.ghost.visible = false;
      this.ghostGeo.setDrawRange(0, 0);
      return;
    }
    const w = ED.ghostWidth * 0.5;
    for (let i = 0; i < n; i++) {
      const j = Math.min(n - 1, i + 1);
      const k = Math.max(0, i - 1);
      let dx = pts[j * 3] - pts[k * 3];
      let dz = pts[j * 3 + 2] - pts[k * 3 + 2];
      const l = Math.sqrt(dx * dx + dz * dz) || 1;
      dx /= l;
      dz /= l;
      const x = pts[i * 3];
      const y = pts[i * 3 + 1] + 0.35;
      const z = pts[i * 3 + 2];
      const o = i * 6;
      this.ghostPos[o] = x - dz * w;
      this.ghostPos[o + 1] = y;
      this.ghostPos[o + 2] = z + dx * w;
      this.ghostPos[o + 3] = x + dz * w;
      this.ghostPos[o + 4] = y;
      this.ghostPos[o + 5] = z - dx * w;
      const a = 0.12 + 0.88 * (i / (n - 1));
      this.ghostA[i * 2] = a;
      this.ghostA[i * 2 + 1] = a;
    }
    const pa = this.ghostGeo.getAttribute('position') as THREE.BufferAttribute;
    const aa = this.ghostGeo.getAttribute('aA') as THREE.BufferAttribute;
    setUpdateRange(pa, n * 6, 0);
    pa.needsUpdate = true;
    setUpdateRange(aa, n * 2, 0);
    aa.needsUpdate = true;
    this.ghostGeo.setDrawRange(0, (n - 1) * 6);
    this.ghost.position.set(0, 0, 0);
    this.ghost.visible = true;
  }

  hideGhost(): void {
    this.ghost.visible = false;
  }

  dispose(): void {
    for (const m of [this.boxes, this.grid, this.ghost]) m.removeFromParent();
    this.boxes.geometry.dispose();
    this.boxMat.dispose();
    this.grid.geometry.dispose();
    this.gridMat.dispose();
    this.ghostGeo.dispose();
    this.ghostMat.dispose();
    this.boxes.dispose();
  }
}
