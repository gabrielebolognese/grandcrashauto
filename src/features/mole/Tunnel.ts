import * as THREE from 'three';
import { InstancedPool } from '../../core/InstancedPool';
import { isMobileDevice } from '../../core/Quality';
import { libMaterial } from '../../core/materials';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import type { GameContext } from '../../game/contracts';
import { MOLE } from './config';
import { buildChamber, buildPortal, buildRing } from './geo';

const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler(0, 0, 0, 'YXZ');
const _p = new THREE.Vector3();
const ONE = new THREE.Vector3(1, 1, 1);
const _col = new THREE.Color();

/** A portal (ABSOLUTE): where the bore crossed the surface. axis = into the tunnel (yaw / pitch of the bore there). */
export interface Portal {
  ax: number;
  ay: number;
  az: number;
  yaw: number;
  pitch: number;
  /** 'exit' = the Mole came out here (breakout), 'entry' = it went under, 'shaft' = the launch shaft (vertical). */
  kind: 'exit' | 'entry' | 'shaft';
  /** Path node index + path generation (the ride follows the path while both ends are still in it). */
  node: number;
  gen: number;
  slot: number;
}

/**
 * The unlit tunnel material: vertex colours, no sun, no fog; the view distance fades it to black (the bore recedes
 * into the dark) and a global flicker pulses the work lights. Shared by the rings and the rock chamber.
 */
export function tunnelMaterial(): THREE.MeshBasicMaterial {
  const m = new THREE.MeshBasicMaterial({ vertexColors: true, fog: false });
  m.name = 'mole.tunnel';
  const u = { uMoleFade: TUNNEL_UNIFORMS.fade, uMoleLight: TUNNEL_UNIFORMS.light };
  m.onBeforeCompile = (sh) => {
    sh.uniforms.uMoleFade = u.uMoleFade;
    sh.uniforms.uMoleLight = u.uMoleLight;
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nvarying float vMoleD;')
      .replace('#include <project_vertex>', '#include <project_vertex>\nvMoleD = -mvPosition.z;');
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying float vMoleD;\nuniform float uMoleFade;\nuniform float uMoleLight;')
      .replace('#include <opaque_fragment>', 'outgoingLight *= uMoleLight * exp(-vMoleD * uMoleFade);\n#include <opaque_fragment>');
  };
  m.customProgramCacheKey = () => 'mole.tunnel.v1';
  return m;
}

export const TUNNEL_UNIFORMS = { fade: { value: 0.018 }, light: { value: 1 } };

/** The x-ray look: additive, through everything. */
export function xrayMaterial(hex: string): THREE.MeshBasicMaterial {
  const m = new THREE.MeshBasicMaterial({
    color: new THREE.Color(hex), transparent: true, opacity: 0.32, blending: THREE.AdditiveBlending, depthTest: false, depthWrite: false,
    side: THREE.DoubleSide, fog: false, toneMapped: false,
  });
  m.name = 'mole.xray';
  return m;
}

/**
 * T6-N08 · the lined tunnel: an InstancedPool of rings (2 LOD bands, colour bands every 50 rings through the instance
 * colour), the portal collars (an InstancedPool, lit), and the rock chamber in front of the cutter. Rings live in
 * their own FIFO (independent of the path: the tunnel stays when the line restarts); the oldest leave first.
 */
export class Tunnel {
  readonly mat: THREE.MeshBasicMaterial;
  readonly xrayMat: THREE.MeshBasicMaterial;
  readonly rings: InstancedPool;
  readonly portalPool: InstancedPool;
  readonly chamber: THREE.Mesh;
  readonly portals: Portal[] = [];
  /** FIFO of ring slots. */
  private fifo: Int32Array;
  private head = 0;
  private count = 0;
  private total = 0;
  readonly cap: number;
  private xray = false;
  private readonly geos: THREE.BufferGeometry[] = [];

  constructor(private ctx: GameContext) {
    const mob = isMobileDevice() || ctx.quality.level === 'low';
    this.cap = Math.max(200, Math.round(mob ? MOLE.maxRingsPhone : MOLE.maxRings));
    this.fifo = new Int32Array(this.cap).fill(-1);
    this.mat = tunnelMaterial();
    this.xrayMat = xrayMaterial(MOLE.xrayTunnel);
    const g0 = buildRing(MOLE.ringStep, 0);
    const g1 = buildRing(MOLE.ringStep, 1);
    this.geos.push(g0, g1);
    this.rings = new InstancedPool({
      owner: 'mole', name: 'mole.rings', geometry: g0, material: this.mat, capacity: this.cap, colors: true,
      lods: [{ geometry: g1, distance: mob ? 70 : 140 }], maxDistance: mob ? 900 : 1800, ctx,
    });
    ctx.engine.scene.add(this.rings.object);
    const pg = buildPortal();
    this.geos.push(pg);
    this.portalPool = new InstancedPool({
      owner: 'mole', name: 'mole.portals', geometry: pg, material: libMaterial('vc.flat', ctx), capacity: 48, castShadow: true, receiveShadow: true, maxDistance: 2500, ctx,
    });
    ctx.engine.scene.add(this.portalPool.object);
    const cg = buildChamber();
    this.geos.push(cg);
    this.chamber = new THREE.Mesh(cg, this.mat);
    this.chamber.name = 'mole.chamber';
    this.chamber.visible = false;
    this.chamber.frustumCulled = false;
  }

  get ringCount(): number {
    return this.count;
  }

  /** A ring at an ABSOLUTE pose. */
  addRing(ax: number, ay: number, az: number, yaw: number, pitch: number): void {
    const o = this.ctx.origin.offset;
    _e.set(-pitch, yaw, 0);
    _q.setFromEuler(_e);
    _m.compose(_p.set(ax - o.x, ay, az - o.z), _q, ONE);
    if (this.count >= this.cap) {
      const old = this.fifo[this.head];
      if (old >= 0) this.rings.remove(old);
      this.fifo[this.head] = -1;
      this.head = (this.head + 1) % this.cap;
      this.count--;
    }
    // colour bands: every 50th ring a painted marker ring, the 25th a lighter one
    const k = this.total++ % 50;
    if (k === 0) _col.setRGB(1.25, 0.95, 0.35);
    else if (k === 25) _col.setRGB(1.1, 1.1, 1.15);
    else {
      const j = 0.92 + ((this.total * 2654435761) >>> 0) / 4294967296 * 0.12;
      _col.setRGB(j, j, j * 0.98);
    }
    const slot = this.rings.add(_m, _col);
    const tail = (this.head + this.count) % this.cap;
    this.fifo[tail] = slot;
    this.count++;
  }

  addPortal(p: Omit<Portal, 'slot'>): Portal {
    const o = this.ctx.origin.offset;
    // +Z of the collar = into the tunnel: a shaft points down, an exit back down the climb, an entry down the dive
    if (p.kind === 'shaft') _e.set(Math.PI / 2, p.yaw, 0);
    else if (p.kind === 'exit') _e.set(Math.abs(p.pitch), p.yaw + Math.PI, 0);
    else _e.set(Math.abs(p.pitch), p.yaw, 0);
    _q.setFromEuler(_e);
    _m.compose(_p.set(p.ax - o.x, p.ay, p.az - o.z), _q, ONE);
    if (this.portals.length >= 48) {
      const old = this.portals.shift()!;
      if (old.slot >= 0) this.portalPool.remove(old.slot);
    }
    const rec: Portal = { ...p, slot: this.portalPool.add(_m) };
    this.portals.push(rec);
    return rec;
  }

  /** Nearest portal to an ABSOLUTE point within maxD (null = none). */
  nearestPortal(ax: number, az: number, maxD: number, skip?: Portal | null): Portal | null {
    let best: Portal | null = null, bd = maxD * maxD;
    for (const p of this.portals) {
      if (p === skip) continue;
      const dx = p.ax - ax, dz = p.az - az;
      const d = dx * dx + dz * dz;
      if (d < bd) {
        bd = d;
        best = p;
      }
    }
    return best;
  }

  /** Every ring and portal goes. */
  fill(): void {
    this.rings.clear();
    this.fifo.fill(-1);
    this.head = this.count = 0;
    this.portalPool.clear();
    this.portals.length = 0;
  }

  setXray(on: boolean): void {
    if (this.xray === on) return;
    this.xray = on;
    for (const m of this.rings.meshes) {
      m.material = on ? this.xrayMat : this.mat;
      m.renderOrder = on ? 20 : 0;
    }
  }

  dispose(): void {
    this.rings.dispose();
    this.portalPool.dispose();
    this.ctx.engine.scene.remove(this.rings.object, this.portalPool.object);
    this.chamber.removeFromParent();
    for (const g of this.geos) g.dispose();
    this.mat.dispose();
    this.xrayMat.dispose();
  }
}

/**
 * The X-ray blueprint grid: a 300 m plane laid on the ground over the Mole, 10 m lines (ABSOLUTE, so they never
 * swim), a brighter 50 m grid, radial fade. Additive, depth-tested (it sits on the streets), 1 draw while x-ray is on.
 */
export function xrayGrid(color: string): THREE.Mesh {
  const geo = new THREE.PlaneGeometry(300, 300, 1, 1);
  geo.rotateX(-Math.PI / 2);
  const mat = new THREE.ShaderMaterial({
    uniforms: { uOrigin: GLOBAL_UNIFORMS.uOrigin, uColor: { value: new THREE.Color(color) }, uCenter: { value: new THREE.Vector3() } },
    vertexShader: `
      varying vec3 vW;
      void main() {
        vec4 w = modelMatrix * vec4(position, 1.0);
        vW = w.xyz;
        gl_Position = projectionMatrix * viewMatrix * w;
      }`,
    fragmentShader: `
      uniform vec3 uOrigin;
      uniform vec3 uColor;
      uniform vec3 uCenter;
      varying vec3 vW;
      float grid(vec2 p, float s, float w) {
        vec2 g = abs(fract(p / s - 0.5) - 0.5) * s;
        vec2 fw = fwidth(p) * w;
        vec2 l = 1.0 - smoothstep(vec2(0.0), fw, g);
        return max(l.x, l.y);
      }
      void main() {
        vec2 a = vW.xz + uOrigin.xz;
        float g = grid(a, 10.0, 1.2) * 0.45 + grid(a, 50.0, 2.2);
        float r = length(vW.xz - uCenter.xz) / 150.0;
        float fade = 1.0 - smoothstep(0.45, 1.0, r);
        gl_FragColor = vec4(uColor * g * fade * 0.55, 1.0);
      }`,
    transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, fog: false, toneMapped: false,
    polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2,
  });
  mat.name = 'mole.grid';
  const m = new THREE.Mesh(geo, mat);
  m.name = 'mole.grid';
  m.userData.owner = 'mole';
  m.userData.noOriginShift = true;
  m.frustumCulled = false;
  m.visible = false;
  m.renderOrder = 19;
  return m;
}
