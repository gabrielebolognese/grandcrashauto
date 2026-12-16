import * as THREE from 'three';
import type { GameContext, IPlaneFactory, PlaneModelInfo } from '../../game/contracts';
import type { PlaneTypeId, PlaneVisual } from '../types';
import { EVERY_PLANE_TYPE, PLANE_TYPES } from '../types';
import { buildTemplate, type PlaneTemplate } from './template';
import { getDesign } from './designs';
import { PlaneVisualImpl } from './visual';
import { getAtlas } from './atlas';
import { GeoBuilder } from './builder';
import { createPlaneMaterials, createGlowMaterial, buildGlowGeometry } from './material';
import { buildImpostorGeometry, createImpostorMaterial } from './impostor';
import { blankPanelTexture } from './instruments';
import { createFlameMaterial, flameGeometry } from './flame';
import { leakWatch } from '../../core/leakWatch';

/**
 * Procedural plane factory (planemodels module). Four original planes built in code — Saltwing S2 trainer,
 * Swiftlet 7 business jet, Tidewing 38 airliner, Pelagic 700 jumbo — each with named breakable parts, torn caps,
 * cabin interiors, cockpit + instruments, animated controls, lights and 3 LODs. Geometry is built once per type and
 * shared by every instance; all planes share one shader program.
 */
export class PlaneFactory implements IPlaneFactory {
  readonly name = 'planeModels';
  readonly models: PlaneModelInfo[] = PLANE_TYPES.map((t) => {
    const d = getDesign(t);
    return { type: t, name: d.name, livery: d.livery, description: d.description };
  });
  private templates = new Map<PlaneTypeId, PlaneTemplate>();
  private warm: THREE.Group | null = null;
  private impostors = new Map<PlaneTypeId, THREE.BufferGeometry>();
  private impMat: THREE.MeshStandardMaterial | null = null;

  constructor(private ctx: GameContext) {}

  init(): void {}

  /** Shared per-type template (geometry, part table). Built on first use. */
  template(type: PlaneTypeId): PlaneTemplate {
    let t = this.templates.get(type);
    if (!t) {
      t = buildTemplate(type);
      this.templates.set(type, t);
    }
    return t;
  }

  create(type: PlaneTypeId): PlaneVisual {
    return leakWatch.track(new PlaneVisualImpl(this.template(type)), 'planes.visual'); // Z08: released in dispose()
  }

  /** P04 sky impostors: the type's merged LOD-2 mesh (root space, SHARED by every plane: never dispose it). */
  mergedGeometry(type: PlaneTypeId): THREE.BufferGeometry {
    return this.template(type).merged;
  }

  /**
   * P04 sky impostors: a ~150–300 triangle version of the type (root space, same origin as a real plane), built from
   * the design curves (the merged LOD 2 is 1.5k–7k triangles: too many for 64 of each in the sky). Cached, shared.
   */
  impostorGeometry(type: PlaneTypeId): THREE.BufferGeometry {
    let g = this.impostors.get(type);
    if (!g) {
      const tpl = this.template(type);
      const com = tpl.design.cockpit.eye.clone().sub(tpl.cockpitEye); // cockpitEye = eye − centre of mass
      g = buildImpostorGeometry(tpl.design, com);
      this.impostors.set(type, g);
    }
    return g;
  }

  /** P04: the one impostor material (vertex colours + night window glow), shared by every impostor mesh. */
  impostorMaterial(): THREE.MeshStandardMaterial {
    return (this.impMat ??= createImpostorMaterial());
  }

  /**
   * Build every template behind the loading bar (geometry is shared, so later create() calls are ~1 ms) and leave a
   * tiny hidden opt-in group (userData.warmup) with one mesh per plane material variant — plane surface, merged LOD,
   * light glows, instrument face, prop blur disc — so the lead's pre-compile covers every plane program.
   */
  warmup(): void {
    for (const t of EVERY_PLANE_TYPE) {
      try {
        this.template(t);
      } catch (err) {
        console.error(`[planeModels] template ${t} failed`, err); // one broken design must not block the others
      }
    }
    try {
      this.ctx.engine.renderer.initTexture(getAtlas());
    } catch {
      /* optional */
    }
    if (this.warm) return;
    const g = new THREE.Group();
    g.name = 'planes-warmup';
    g.userData.warmup = true;
    g.userData.noOriginShift = true;
    g.visible = false;
    g.position.set(0, -800, 0);
    const mats = createPlaneMaterials(getAtlas(), null);
    const box = new GeoBuilder();
    box.box(0, 0, 0, 0.5, 0.5, 0.5);
    const geo = box.build();
    const m1 = new THREE.Mesh(geo, mats.main);
    m1.customDepthMaterial = mats.depth;
    m1.castShadow = true;
    const m2 = new THREE.Mesh(geo, mats.merged);
    m2.customDepthMaterial = mats.depthMerged;
    m2.castShadow = true;
    const glow = createGlowMaterial();
    glow.uniforms.uOn.value.set(1, 1, 1, 1);
    const gGeo = buildGlowGeometry([{ pos: new THREE.Vector3(), color: [1, 0, 0], kind: 0, size: 0.3, phase: 0, dir: new THREE.Vector3(0, 0, 1), part: '' }], new THREE.Vector3());
    const m3 = new THREE.Mesh(gGeo, glow.mat);
    const instrMat = new THREE.MeshBasicMaterial({ map: blankPanelTexture(), toneMapped: false });
    const discMat = new THREE.MeshBasicMaterial({ color: 0x1c1d20, transparent: true, opacity: 0.2, depthWrite: false, side: THREE.DoubleSide });
    const plane = new THREE.PlaneGeometry(0.5, 0.5);
    const m4 = new THREE.Mesh(plane, instrMat);
    const m5 = new THREE.Mesh(plane, discMat);
    const flame = createFlameMaterial(); // P01 afterburner program
    flame.uniforms.uLevel.value = 1;
    const m6 = new THREE.Mesh(flameGeometry(), flame.mat);
    for (const m of [m1, m2, m3, m4, m5, m6]) {
      m.userData.warmup = true;
      g.add(m);
    }
    this.ctx.engine.scene.add(g);
    this.warm = g;
    // T1 hook (Z02): the hidden group stays (6 tiny meshes, never drawn). Disposing its materials after 20 s released
    // the programs nobody else was using yet (glows, instruments, prop disc, afterburner: usedTimes → 0 → deleted), so
    // the first Become into a plane recompiled them mid-game: the 'first jumbo' hitch.
  }
}
