import * as THREE from 'three';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import { FAR_SQUASH_PARS, HORIZON_UNIFORMS } from '../../terrain/horizon';

/**
 * B06 · CANOPY BURST parrots: a big blast in the jungle launches a flock of up to 200 bright macaw-like parrots (red,
 * blue, gold, green) out of the canopy. ONE instanced draw, flown entirely in the vertex shader (no CPU per bird):
 * they explode outward and up from the blast for ~3 s, then wheel in wide rings over the canopy (each on its own
 * lane, height and speed, wings flapping), drifting outward until they scatter and vanish after ~30 s. A newer burst
 * takes the flock over. The centre is a LOCAL uniform (shifted on originShift); the mesh is `noOriginShift`.
 */

const VERT = /* glsl */ `
attribute vec4 aP;
attribute vec3 aC;
attribute vec3 aC2;
attribute float aWing;
uniform float uTime;
uniform float uT0;
uniform vec4 uCenter;
uniform vec3 uSunDir;
varying vec3 vCol;
varying float vDist;
varying float vLight;
${FAR_SQUASH_PARS}
void main() {
  float age = uTime - uT0;
  float phi = aP.x;
  float lane = aP.y;
  float hgt = aP.z;
  float spd = aP.w;
  float life = 30.0;
  float vis = step(0.0, age) * (1.0 - smoothstep(life - 4.0, life, age));
  float R = uCenter.w;
  // launch: out and up from the blast; then wheel over the canopy, drifting outward
  vec3 launch = vec3(cos(phi), 0.0, sin(phi)) * age * 13.0 * spd + vec3(0.0, age * 15.0 * spd, 0.0);
  float w = (0.32 + 0.18 * spd) * (lane > 0.5 ? 1.0 : -1.0);
  float a = phi + w * max(age - 1.5, 0.0);
  float rw = R * (0.9 + 1.4 * lane) + max(age - 6.0, 0.0) * 3.5 * spd;
  vec3 orbit = vec3(cos(a) * rw, 34.0 + hgt * 46.0 + 7.0 * sin(age * 0.8 + phi * 3.0), sin(a) * rw);
  float e = smoothstep(0.5, 3.5, age);
  vec3 c = uCenter.xyz + mix(launch, orbit, e);
  // heading: the orbit's tangent (or straight out while launching)
  vec2 tang = mix(vec2(cos(phi), sin(phi)), vec2(-sin(a), cos(a)) * sign(w), e);
  tang = normalize(tang + 1e-4);
  // model: x = span (wings), z = along the body; flap the wing tips
  vec3 p = position * 1.7;
  float flap = sin(uTime * 13.0 * spd + phi * 7.0) * aWing;
  p.y += flap * abs(p.x) * 0.9;
  // body frame: forward = tang, right = (forward.z, -forward.x), a little bank into the turn
  vec3 fwd = vec3(tang.x, 0.0, tang.y);
  vec3 right = vec3(tang.y, 0.0, -tang.x);
  vec3 up = vec3(0.0, 1.0, 0.0) + right * 0.35 * e * sign(w);
  vec3 wp = c + right * p.x + up * p.y + fwd * p.z;
  wp = mix(c, wp, vis);
  vCol = mix(aC, aC2, abs(aWing));
  vec3 n = normalize(up + right * flap * 0.5);
  vLight = 0.55 + 0.45 * max(dot(n, uSunDir), 0.0);
  vec4 mv = viewMatrix * vec4(wp, 1.0);
  vDist = length(mv.xyz);
  gl_Position = projectionMatrix * farSquash(mv);
}
`;

const FRAG = /* glsl */ `
uniform float uNight;
uniform vec3 uFogColor;
uniform float uFogNear;
uniform float uFogFar;
varying vec3 vCol;
varying float vDist;
varying float vLight;
void main() {
  vec3 col = vCol * vLight * (1.0 - 0.7 * uNight);
  float f = smoothstep(uFogNear, uFogFar, vDist);
  gl_FragColor = vec4(mix(col, uFogColor, f), 1.0);
}
`;

const PALETTE: [number, number][] = [
  [0xe0303c, 0xffd23a],
  [0xd82a30, 0x2a6ee0],
  [0x2a6ee0, 0xffd23a],
  [0x2ec05a, 0x2a6ee0],
  [0xffc21a, 0x2a8ee0],
  [0x3cc05a, 0xe0503c],
];

export class ParrotFlock {
  private mesh: THREE.Mesh | null = null;
  private mat: THREE.ShaderMaterial | null = null;
  private readonly uniforms = {
    uTime: GLOBAL_UNIFORMS.uTime,
    uNight: GLOBAL_UNIFORMS.uNight,
    uSunDir: GLOBAL_UNIFORMS.uSunDir,
    uFogColor: GLOBAL_UNIFORMS.uFogColor,
    uFogNear: GLOBAL_UNIFORMS.uFogNear,
    uFogFar: GLOBAL_UNIFORMS.uFogFar,
    uTSquash: HORIZON_UNIFORMS.uTSquash,
    uT0: { value: -1e6 },
    uCenter: { value: new THREE.Vector4(0, 0, 0, 30) },
  };
  private capacity = 200;
  bursts = 0;
  /** Game seconds left of the current flight. */
  private left = 0;

  constructor(private ctx: GameContext) {}

  private material(): THREE.ShaderMaterial {
    return (this.mat ??= new THREE.ShaderMaterial({ uniforms: this.uniforms, vertexShader: VERT, fragmentShader: FRAG, side: THREE.DoubleSide }));
  }

  warmup(): void {
    warmMaterials(this.ctx, [{ material: this.material(), geometry: this.geometry(4) }]);
  }

  /** A low-poly parrot: body + tail (aWing 0), two wings (aWing ±1 at the tips), × count instances. */
  private geometry(count: number): THREE.InstancedBufferGeometry {
    const pos: number[] = [];
    const wing: number[] = [];
    const tri = (a: number[], b: number[], c: number[], w: number[]) => {
      pos.push(...a, ...b, ...c);
      wing.push(...w);
    };
    // body (a thin diamond along z), tail
    tri([0, 0.06, 0.45], [-0.09, 0, 0], [0.09, 0, 0], [0, 0, 0]);
    tri([-0.09, 0, 0], [0, 0.02, -0.5], [0.09, 0, 0], [0, 0, 0]);
    tri([-0.05, 0.01, -0.45], [0, 0, -0.85], [0.05, 0.01, -0.45], [0, 0, 0]);
    // wings: root along the body, tip out to the side
    tri([0.08, 0.02, 0.18], [0.08, 0.02, -0.2], [0.62, 0.0, -0.05], [0.3, 0.3, 1]);
    tri([-0.08, 0.02, 0.18], [-0.62, 0.0, -0.05], [-0.08, 0.02, -0.2], [0.3, 1, 0.3]);
    const g = new THREE.InstancedBufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.setAttribute('aWing', new THREE.Float32BufferAttribute(wing, 1));
    const P = new Float32Array(count * 4);
    const C = new Float32Array(count * 3);
    const C2 = new Float32Array(count * 3);
    const c = new THREE.Color();
    let s = 12345;
    const rnd = () => {
      s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
      return s / 4294967296;
    };
    for (let i = 0; i < count; i++) {
      P[i * 4] = rnd() * Math.PI * 2;
      P[i * 4 + 1] = rnd();
      P[i * 4 + 2] = rnd();
      P[i * 4 + 3] = 0.8 + 0.4 * rnd();
      const pal = PALETTE[Math.floor(rnd() * PALETTE.length) % PALETTE.length];
      c.setHex(pal[0]);
      C[i * 3] = c.r;
      C[i * 3 + 1] = c.g;
      C[i * 3 + 2] = c.b;
      c.setHex(pal[1]);
      C2[i * 3] = c.r;
      C2[i * 3 + 1] = c.g;
      C2[i * 3 + 2] = c.b;
    }
    g.setAttribute('aP', new THREE.InstancedBufferAttribute(P, 4));
    g.setAttribute('aC', new THREE.InstancedBufferAttribute(C, 3));
    g.setAttribute('aC2', new THREE.InstancedBufferAttribute(C2, 3));
    g.instanceCount = count;
    g.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e5);
    return g;
  }

  /** Launch the flock from a LOCAL point (ground at the blast), `radius` = the blast's, `count` birds (≤ 200). */
  burst(at: THREE.Vector3, radius: number, count: number): void {
    const n = Math.max(8, Math.min(200, Math.round(count)));
    if (!this.mesh) {
      const mesh = new THREE.Mesh(this.geometry(this.capacity), this.material());
      mesh.userData.owner = 'jungle.parrots';
      mesh.userData.noOriginShift = true;
      mesh.frustumCulled = false;
      this.ctx.engine.scene.add(mesh);
      this.mesh = mesh;
    }
    (this.mesh.geometry as THREE.InstancedBufferGeometry).instanceCount = n;
    this.uniforms.uCenter.value.set(at.x, at.y, at.z, Math.max(25, radius * 1.4));
    this.uniforms.uT0.value = GLOBAL_UNIFORMS.uTime.value;
    this.mesh.visible = true;
    this.left = 31;
    this.bursts++;
  }

  update(dt: number): void {
    if (!this.mesh || !this.mesh.visible) return;
    this.left -= dt;
    if (this.left <= 0) this.mesh.visible = false;
  }

  shift(dx: number, dz: number): void {
    const c = this.uniforms.uCenter.value;
    c.x -= dx;
    c.z -= dz;
  }

  get flying(): boolean {
    return !!this.mesh?.visible;
  }

  dispose(): void {
    if (this.mesh) {
      this.mesh.removeFromParent();
      this.mesh.geometry.dispose();
    }
    this.mesh = null;
    this.mat?.dispose();
    this.mat = null;
  }
}
