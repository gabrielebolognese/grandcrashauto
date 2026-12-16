import * as THREE from 'three';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { setUpdateRange } from '../../core/nogc';

/**
 * ONE draw call for every bright weapon streak: tracers (velocity-stretched axial billboards), rocket flames,
 * muzzle flashes and blinking charge lights (round camera-facing sprites). Instanced quads, additive, written from
 * data every frame (LOCAL coords, `noOriginShift`: the weapon system shifts its own data on originShift).
 */

const VS = /* glsl */ `
attribute vec2 aCorner;
attribute vec3 iHead;
attribute vec4 iDir;
attribute vec4 iCol;
varying vec2 vUv;
varying vec3 vCol;
varying float vSprite;
varying float vBeam;
void main() {
  vUv = aCorner;
  vCol = iCol.rgb;
  float len = iDir.w;
  vBeam = iCol.a < 0.0 ? 1.0 : 0.0;
  float wid = abs(iCol.a);
  if (len > 0.0) {
    vSprite = 0.0;
    vec3 axis = iDir.xyz;
    vec3 p = iHead - axis * (aCorner.y * len);
    vec3 toCam = normalize(cameraPosition - p);
    vec3 side = cross(axis, toCam);
    float sl = length(side);
    side = sl > 1e-4 ? side / sl : vec3(1.0, 0.0, 0.0);
    // a little wider at the head (beams: constant width)
    p += side * aCorner.x * wid * (vBeam > 0.5 ? 0.5 : 0.55 - 0.25 * aCorner.y);
    gl_Position = projectionMatrix * viewMatrix * vec4(p, 1.0);
  } else {
    vSprite = 1.0;
    vec4 mv = viewMatrix * vec4(iHead, 1.0);
    float a = iDir.x; // rotation
    vec2 c = vec2(aCorner.x, aCorner.y * 2.0 - 1.0);
    c = vec2(c.x * cos(a) - c.y * sin(a), c.x * sin(a) + c.y * cos(a));
    mv.xy += c * wid * 0.5;
    gl_Position = projectionMatrix * mv;
  }
}`;

const FS = /* glsl */ `
uniform float uTime;
varying vec2 vUv;
varying vec3 vCol;
varying float vSprite;
varying float vBeam;
void main() {
  float a;
  if (vSprite > 0.5) {
    vec2 c = vec2(vUv.x, vUv.y * 2.0 - 1.0);
    float d = length(c);
    float core = pow(max(0.0, 1.0 - d), 2.2);
    float rays = max(0.0, 1.0 - abs(c.x * c.y) * 22.0) * max(0.0, 1.0 - d) * 0.55;
    a = core + rays;
  } else {
    float s = 1.0 - vUv.x * vUv.x;
    float along = vBeam > 0.5 ? 0.8 + 0.2 * sin(vUv.y * 90.0 - uTime * 55.0) : pow(max(0.0, 1.0 - vUv.y), 1.4);
    a = s * s * along;
  }
  if (a < 0.004) discard;
  gl_FragColor = vec4(vCol * a, a);
}`;

function upload(a: THREE.InstancedBufferAttribute, count: number): void {
  setUpdateRange(a, count);
  a.needsUpdate = true;
}

export class Tracers {
  readonly mesh: THREE.Mesh;
  private geo: THREE.InstancedBufferGeometry;
  private head: Float32Array;
  private dir: Float32Array;
  private col: Float32Array;
  private aHead: THREE.InstancedBufferAttribute;
  private aDir: THREE.InstancedBufferAttribute;
  private aCol: THREE.InstancedBufferAttribute;
  private n = 0;
  readonly cap: number;

  constructor(scene: THREE.Scene, cap: number) {
    this.cap = cap;
    const g = new THREE.InstancedBufferGeometry();
    // quad: x = side -1..1, y = along 0 (head) .. 1 (tail)
    g.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], 3));
    g.setAttribute('aCorner', new THREE.Float32BufferAttribute([-1, 0, 1, 0, -1, 1, 1, 1], 2));
    g.setIndex([0, 2, 1, 1, 2, 3]);
    this.head = new Float32Array(cap * 3);
    this.dir = new Float32Array(cap * 4);
    this.col = new Float32Array(cap * 4);
    this.aHead = new THREE.InstancedBufferAttribute(this.head, 3).setUsage(THREE.DynamicDrawUsage);
    this.aDir = new THREE.InstancedBufferAttribute(this.dir, 4).setUsage(THREE.DynamicDrawUsage);
    this.aCol = new THREE.InstancedBufferAttribute(this.col, 4).setUsage(THREE.DynamicDrawUsage);
    g.setAttribute('iHead', this.aHead);
    g.setAttribute('iDir', this.aDir);
    g.setAttribute('iCol', this.aCol);
    g.instanceCount = 0;
    this.geo = g;
    const mat = new THREE.ShaderMaterial({
      vertexShader: VS,
      fragmentShader: FS,
      uniforms: { uTime: GLOBAL_UNIFORMS.uTime },
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
    });
    this.mesh = new THREE.Mesh(g, mat);
    this.mesh.name = 'weapons-tracers';
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 8;
    this.mesh.userData.noOriginShift = true;
    this.mesh.userData.warmup = true;
    scene.add(this.mesh);
  }

  begin(): void {
    this.n = 0;
  }

  /** A streak from the head back along -dir (unit) for len metres. Colour components may exceed 1 (bloom). */
  streak(hx: number, hy: number, hz: number, dx: number, dy: number, dz: number, len: number, width: number, r: number, g: number, b: number): void {
    const i = this.n;
    if (i >= this.cap || !(len > 0.01)) return;
    this.n = i + 1;
    this.head[i * 3] = hx;
    this.head[i * 3 + 1] = hy;
    this.head[i * 3 + 2] = hz;
    this.dir[i * 4] = dx;
    this.dir[i * 4 + 1] = dy;
    this.dir[i * 4 + 2] = dz;
    this.dir[i * 4 + 3] = len;
    this.col[i * 4] = r;
    this.col[i * 4 + 1] = g;
    this.col[i * 4 + 2] = b;
    this.col[i * 4 + 3] = width;
  }

  /** A beam of constant width from the head back along -dir for len metres (no tail fade, shimmering). */
  beam(hx: number, hy: number, hz: number, dx: number, dy: number, dz: number, len: number, width: number, r: number, g: number, b: number): void {
    const before = this.n;
    this.streak(hx, hy, hz, dx, dy, dz, len, width, r, g, b);
    if (this.n > before) this.col[before * 4 + 3] = -width;
  }

  /** A round glow (star) of `size` metres, rotated by rot (rad). */
  sprite(x: number, y: number, z: number, size: number, r: number, g: number, b: number, rot = 0): void {
    const i = this.n;
    if (i >= this.cap || !(size > 0.01)) return;
    this.n = i + 1;
    this.head[i * 3] = x;
    this.head[i * 3 + 1] = y;
    this.head[i * 3 + 2] = z;
    this.dir[i * 4] = rot;
    this.dir[i * 4 + 1] = 0;
    this.dir[i * 4 + 2] = 0;
    this.dir[i * 4 + 3] = 0;
    this.col[i * 4] = r;
    this.col[i * 4 + 1] = g;
    this.col[i * 4 + 2] = b;
    this.col[i * 4 + 3] = size;
  }

  end(): void {
    const n = this.n;
    this.geo.instanceCount = n;
    this.mesh.visible = n > 0;
    if (!n) return;
    upload(this.aHead, n * 3);
    upload(this.aDir, n * 4);
    upload(this.aCol, n * 4);
  }

  get count(): number {
    return this.n;
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.geo.dispose();
    (this.mesh.material as THREE.Material).dispose();
  }
}
