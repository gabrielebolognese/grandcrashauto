import * as THREE from 'three';
import { libMaterial, sharedMaterial } from '../../core/materials';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import { buildBarrel, buildBike, buildGlobe, buildGondola, buildLot, buildLotFar, buildSafetyNet, buildTurret, buildWheel } from './Lot';
import { CIRCUS } from './config';
import { makeCanvasMaterial } from './TentMaterial';

/**
 * T8-N03 · geometries and materials every circus shares (built once at init, kept for the session: sites come and
 * go with streaming, their programs never recompile). The canvas keeper material holds the canvas program alive.
 */
export class CircusAssets {
  readonly lotGeo: THREE.BufferGeometry;
  /** ASK-T1: lot + poles + cannon merged (the far LOD, one draw). */
  readonly lotFarGeo: THREE.BufferGeometry;
  readonly safetyGeo: THREE.BufferGeometry;
  readonly poleGeo: THREE.BufferGeometry;
  readonly turretGeo: THREE.BufferGeometry;
  readonly barrelGeo: THREE.BufferGeometry;
  readonly bikeGeo: THREE.BufferGeometry;
  readonly wheelGeo: THREE.BufferGeometry;
  readonly gondolaGeo: THREE.BufferGeometry;
  private globes: (THREE.BufferGeometry | null)[] = [null, null];
  readonly vcMat: THREE.Material;
  readonly glossMat: THREE.Material;
  readonly steelMat: THREE.Material;
  readonly poleMat: THREE.Material;
  readonly lineMat: THREE.LineBasicMaterial;
  readonly arcMat: THREE.LineBasicMaterial;
  private keeper: THREE.MeshStandardMaterial;
  private keeperGeo: THREE.BufferGeometry;

  constructor(ctx: GameContext) {
    this.lotGeo = buildLot();
    this.safetyGeo = buildSafetyNet();
    this.poleGeo = new THREE.CylinderGeometry(1, 1, 1, 8, 1);
    this.poleGeo.translate(0, 0.5, 0);
    this.turretGeo = buildTurret();
    this.barrelGeo = buildBarrel();
    this.bikeGeo = buildBike();
    this.wheelGeo = buildWheel(CIRCUS.ferris.radius, CIRCUS.ferris.gondolas);
    this.gondolaGeo = buildGondola();
    this.lotFarGeo = buildLotFar(this.lotGeo, this.turretGeo, this.barrelGeo);
    this.vcMat = libMaterial('vc.flat');
    this.glossMat = libMaterial('vc.glossy');
    this.steelMat = this.glossMat;
    this.poleMat = libMaterial('ic.flat');
    this.lineMat = sharedMaterial('circus:rope', () => new THREE.LineBasicMaterial({ color: 0x3b3f4a }));
    this.arcMat = sharedMaterial('circus:arc', () => new THREE.LineBasicMaterial({ color: 0xffe39a, toneMapped: false }));
    this.keeper = makeCanvasMaterial(0.15).mat;
    this.keeper.name = 'circus.canvas.keeper';
    this.keeperGeo = new THREE.PlaneGeometry(1, 1);
    warmMaterials(ctx, [
      { material: this.vcMat, shadow: true },
      { material: this.glossMat, shadow: true },
      { material: this.glossMat, instanced: true, shadow: true },
      { material: this.poleMat, instanced: 'color', shadow: true },
      { material: this.lineMat, line: true },
      { material: this.arcMat, line: true },
      { material: this.keeper, shadow: true, geometry: this.keeperGeo },
    ]);
  }

  globeGeo(low: boolean): THREE.BufferGeometry {
    const i = low ? 1 : 0;
    return (this.globes[i] ??= buildGlobe(CIRCUS.globe.radius, low));
  }

  dispose(): void {
    for (const g of [this.lotGeo, this.lotFarGeo, this.safetyGeo, this.poleGeo, this.turretGeo, this.barrelGeo, this.bikeGeo, this.wheelGeo, this.gondolaGeo, this.keeperGeo]) g.dispose();
    for (const g of this.globes) g?.dispose();
    this.keeper.dispose();
  }
}
