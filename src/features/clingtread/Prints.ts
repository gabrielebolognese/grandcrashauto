import * as THREE from 'three';
import { InstancedPool } from '../../core/InstancedPool';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import { CLING } from './config';

const _m = new THREE.Matrix4();
const _x = new THREE.Vector3();
const _y = new THREE.Vector3();
const _z = new THREE.Vector3();
const _p = new THREE.Vector3();
const _c = new THREE.Color();

/**
 * T6-N11 · Tyre prints: ONE InstancedPool (owner `clingtread`) of dark rubber quads laid on steep surfaces, a ring
 * buffer (oldest goes first), shrinking away over the last 10 s of their life. At night (uNight) they glow faint
 * green. Origin-shift free (the pool is a top-level child: core moves it).
 */
export class Prints {
  readonly pool: InstancedPool;
  private readonly mat: THREE.MeshBasicMaterial;
  private readonly geo: THREE.PlaneGeometry;
  private readonly slots: Int32Array;
  private readonly born: Float32Array;
  private readonly cap: number;
  private head = 0;
  private n = 0;
  private time = 0;
  private sweep = 0;
  /** Prints laid this session. */
  total = 0;

  constructor(private ctx: GameContext) {
    this.cap = Math.max(16, Math.floor(ctx.quality.isMobile ? CLING.printCapPhone : CLING.printCap));
    this.geo = new THREE.PlaneGeometry(1, 1);
    this.geo.rotateX(-Math.PI / 2); // lies in XZ, normal +Y
    const mat = new THREE.MeshBasicMaterial({ color: 0xffffff, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 });
    mat.onBeforeCompile = (sh) => {
      sh.uniforms.uNight = GLOBAL_UNIFORMS.uNight;
      sh.fragmentShader = sh.fragmentShader
        .replace('void main() {', 'uniform float uNight;\nvoid main() {')
        .replace('#include <color_fragment>', '#include <color_fragment>\n  diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.25, 1.0, 0.5) * (0.35 + 0.65 * diffuseColor.r * 4.0), clamp(uNight, 0.0, 1.0) * 0.8);');
    };
    mat.customProgramCacheKey = () => 'clingtread.prints';
    this.mat = mat;
    this.pool = new InstancedPool({ owner: 'clingtread', geometry: this.geo, material: mat, capacity: this.cap, colors: true, maxDistance: 900, name: 'clingtread.prints', ctx });
    this.pool.object.userData.owner = 'clingtread';
    ctx.engine.scene.add(this.pool.object);
    this.slots = new Int32Array(this.cap).fill(-1);
    this.born = new Float32Array(this.cap);
    try {
      warmMaterials(ctx, [{ material: mat, instanced: 'color' }]);
    } catch {
      /* warm-up is best effort */
    }
  }

  /** One print at LOCAL point p on a surface with normal n, long axis along dir. */
  add(p: THREE.Vector3, n: THREE.Vector3, dir: THREE.Vector3): void {
    _y.copy(n);
    _z.copy(dir).addScaledVector(n, -dir.dot(n));
    if (_z.lengthSq() < 1e-6) return;
    _z.normalize();
    _x.crossVectors(_y, _z);
    _p.copy(p).addScaledVector(n, 0.03);
    _m.makeBasis(_x.multiplyScalar(CLING.printW), _y, _z.multiplyScalar(CLING.printL));
    _m.setPosition(_p);
    const i = this.head;
    if (this.slots[i] >= 0) this.pool.remove(this.slots[i]);
    else this.n++;
    const k = 0.1 + Math.random() * 0.06;
    this.slots[i] = this.pool.add(_m, _c.setRGB(k, k, k * 1.05));
    this.born[i] = this.time;
    this.head = (i + 1) % this.cap;
    this.total++;
  }

  update(dt: number): void {
    this.time += dt;
    if ((this.sweep -= dt) > 0 || this.n === 0) return;
    this.sweep = 0.5;
    const life = CLING.printLife;
    // walk from the oldest: everything past life goes, the last 10 s shrink
    for (let j = 0; j < this.cap; j++) {
      const i = (this.head + j) % this.cap;
      const s = this.slots[i];
      if (s < 0) continue;
      const age = this.time - this.born[i];
      if (age < life - 10) break;
      if (age >= life) {
        this.pool.remove(s);
        this.slots[i] = -1;
        this.n--;
        continue;
      }
      if (this.pool.getMatrix(s, _m)) {
        const f = Math.max(0.05, (life - age) / 10);
        _m.decompose(_p, _q, _x);
        _m.compose(_p, _q, _x.set(CLING.printW * f, 1, CLING.printL * f));
        this.pool.set(s, _m);
      }
    }
  }

  get count(): number {
    return this.n;
  }

  clear(): void {
    for (let i = 0; i < this.cap; i++) {
      if (this.slots[i] >= 0) this.pool.remove(this.slots[i]);
      this.slots[i] = -1;
    }
    this.n = 0;
  }

  dispose(): void {
    this.clear();
    this.pool.object.removeFromParent();
    this.pool.dispose();
    this.geo.dispose();
    this.mat.dispose();
  }
}

const _q = new THREE.Quaternion();
