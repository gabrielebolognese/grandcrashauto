import * as THREE from 'three';
import {
  dropBoxGeo, dropHatchGeo, hoodBarrelGeo, hoodBaseGeo, hubSpikeGeo, ploughGeo, podGeo, spikeBarGeo, turretBaseGeo, turretHeadGeo,
} from './geometry';

/** Piece kinds (one InstancedMesh each; a kind nobody carries is invisible = 0 draw calls). */
export const K_TURRET_BASE = 0, K_TURRET_HEAD = 1, K_HOOD_BASE = 2, K_HOOD_BARREL = 3, K_DROP_BOX = 4, K_DROP_HATCH = 5,
  K_PLOUGH = 6, K_SPIKE_BAR = 7, K_HUB = 8, K_POD = 9;
export const KINDS = 10;
const NAMES = ['turretBase', 'turretHead', 'hoodBase', 'hoodBarrel', 'dropBox', 'dropHatch', 'plough', 'spikeBar', 'hubSpike', 'pod'];
/** Instances per kind: the player + AI carriers (hub spikes: up to 12 wheels each). */
const CAP = [12, 12, 12, 24, 12, 12, 12, 12, 96, 12];

/**
 * V08 · hardware renderer: immediate-mode instancing. Every frame the system pushes (kind, world matrix, paint) for
 * every carrier; `end()` uploads what changed. The meshes sit at the scene root with identity transforms and
 * `noOriginShift` (matrices are rebuilt from the carriers' roots each frame, so the floating origin is free).
 * One shared material: vertex colours, `aPaint` mixes in the carrier's paint (instanceColor). Armour plates are
 * per-vehicle geometry (the player's own Mesh, same material).
 */
export class Hardware {
  readonly mat: THREE.MeshStandardMaterial;
  readonly meshes: THREE.InstancedMesh[] = [];
  readonly geos: THREE.BufferGeometry[] = [];
  /** The player's armour plates (geometry rebuilt per vehicle shape). */
  readonly armour: THREE.Mesh;
  private n = new Int32Array(KINDS);
  private prevN = new Int32Array(KINDS);
  private built = false;

  constructor() {
    this.mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.52, metalness: 0.45 });
    this.mat.onBeforeCompile = (s) => {
      s.vertexShader = s.vertexShader
        .replace('#include <common>', '#include <common>\nattribute float aPaint;')
        .replace(
          '#include <color_vertex>',
          // three r187: vColor is a vec4 (USE_COLOR = an RGB colour attribute, our geometries)
          `#if defined( USE_COLOR ) || defined( USE_COLOR_ALPHA ) || defined( USE_INSTANCING_COLOR )
  vColor = vec4( 1.0 );
#endif
#ifdef USE_COLOR_ALPHA
  vColor *= color;
#elif defined( USE_COLOR )
  vColor.rgb *= color;
#endif
#ifdef USE_INSTANCING_COLOR
  vColor.rgb = mix( vColor.rgb, vColor.rgb * instanceColor.rgb, aPaint );
#endif`,
        );
    };
    this.mat.customProgramCacheKey = () => 'v08-hardware';
    this.armour = new THREE.Mesh(new THREE.BufferGeometry(), this.mat);
    this.armour.name = 'mounts-armour';
    this.armour.castShadow = true;
    this.armour.visible = false;
    this.armour.matrixAutoUpdate = false;
    this.armour.frustumCulled = false;
    this.armour.userData.noOriginShift = true;
    this.armour.userData.perfOwner = 'mounts';
  }

  /** Geometries + meshes (init, behind the loading bar). */
  build(scene: THREE.Scene): void {
    if (this.built) return;
    this.built = true;
    const makers = [turretBaseGeo, turretHeadGeo, hoodBaseGeo, hoodBarrelGeo, dropBoxGeo, dropHatchGeo, ploughGeo, spikeBarGeo, hubSpikeGeo, podGeo];
    for (let k = 0; k < KINDS; k++) {
      const g = makers[k]();
      this.geos.push(g);
      const m = new THREE.InstancedMesh(g, this.mat, CAP[k]);
      m.name = `mounts-${NAMES[k]}`;
      m.count = 0;
      m.visible = false;
      m.castShadow = true;
      m.receiveShadow = false;
      m.frustumCulled = false;
      m.matrixAutoUpdate = false;
      m.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      m.setColorAt(0, new THREE.Color(1, 1, 1));
      m.instanceColor!.setUsage(THREE.DynamicDrawUsage);
      m.userData.noOriginShift = true;
      m.userData.perfOwner = 'mounts';
      this.meshes.push(m);
      scene.add(m);
    }
    scene.add(this.armour);
  }

  begin(): void {
    this.n.fill(0);
  }

  /** One piece instance (world matrix, paint). */
  push(kind: number, m: THREE.Matrix4, paint: THREE.Color): void {
    const i = this.n[kind];
    if (i >= CAP[kind]) return;
    const mesh = this.meshes[kind];
    if (!mesh) return;
    mesh.setMatrixAt(i, m);
    mesh.setColorAt(i, paint);
    this.n[kind] = i + 1;
  }

  end(): void {
    for (let k = 0; k < this.meshes.length; k++) {
      const mesh = this.meshes[k];
      const c = this.n[k];
      if (c !== this.prevN[k]) {
        mesh.count = c;
        mesh.visible = c > 0;
        this.prevN[k] = c;
      }
      if (c > 0) {
        mesh.instanceMatrix.needsUpdate = true;
        if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
      }
    }
  }

  /** Swap the player's armour geometry (null = none). */
  setArmourGeometry(g: THREE.BufferGeometry | null): void {
    const old = this.armour.geometry;
    this.armour.geometry = g ?? new THREE.BufferGeometry();
    if (old !== this.armour.geometry) old.dispose();
    if (!g) this.armour.visible = false;
  }

  /** Live instances per kind (stats). */
  counts(): Record<string, number> {
    const o: Record<string, number> = {};
    for (let k = 0; k < KINDS; k++) if (this.n[k]) o[NAMES[k]] = this.n[k];
    return o;
  }

  get draws(): number {
    let d = this.armour.visible ? 1 : 0;
    for (let k = 0; k < KINDS; k++) if (this.n[k]) d++;
    return d;
  }

  dispose(): void {
    for (const m of this.meshes) {
      m.removeFromParent();
      m.dispose();
    }
    for (const g of this.geos) g.dispose();
    this.meshes.length = 0;
    this.geos.length = 0;
    this.armour.removeFromParent();
    this.armour.geometry.dispose();
    this.mat.dispose();
  }
}
