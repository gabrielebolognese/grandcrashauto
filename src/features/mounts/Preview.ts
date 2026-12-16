import * as THREE from 'three';
import { sharedMaterial } from '../../core/materials';
import type { CarVisual } from '../../game/contracts';
import { MCFG } from './config';
import {
  armourGeo, DROP_HINGE, dropBoxGeo, dropHatchGeo, HOOD_BARRELS, hoodBarrelGeo, hoodBaseGeo, hubSpikeGeo, PLOUGH_W, ploughGeo, podGeo,
  spikeBarGeo, TURRET_PIVOT, turretBaseGeo, turretHeadGeo,
} from './geometry';
import { ploughSY } from './Carriers';
import { frameFromVisual, newFrame } from './MountPoints';
import type { MountLoadout } from './types';

const uPaint = { value: new THREE.Color(1, 1, 1) };
const UP = new THREE.Vector3(0, 1, 0);

/** The garage preview material: vertex colours, `aPaint` tinted by the build's paint (a uniform: one car at a time). */
function previewMat(): THREE.MeshStandardMaterial {
  return sharedMaterial('mounts.preview', () => {
    const m = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.45, metalness: 0.5 });
    m.onBeforeCompile = (s) => {
      s.uniforms.uPaint = uPaint;
      s.vertexShader = s.vertexShader
        .replace('#include <common>', '#include <common>\nattribute float aPaint;\nuniform vec3 uPaint;')
        .replace('#include <color_vertex>', '#include <color_vertex>\n#ifdef USE_COLOR\n  vColor.rgb = mix( vColor.rgb, vColor.rgb * uPaint, aPaint );\n#endif');
    };
    m.customProgramCacheKey = () => 'v08-preview';
    return m;
  });
}

/**
 * V08 slice C · garage preview: the hero car's hardware as plain meshes under the garage visual's root (it turns with
 * the turntable, lands in the garage's AO / contact shadow). Rebuilt on every change (a handful of meshes); its own
 * geometries (the car's disposal may free them: three re-uploads a disposed geometry when it is drawn again).
 */
export class MountPreview {
  private group: THREE.Group | null = null;
  private geos: Record<string, THREE.BufferGeometry> | null = null;
  private armour: THREE.BufferGeometry | null = null;
  private frame = newFrame();

  private geo(name: string): THREE.BufferGeometry {
    if (!this.geos) {
      this.geos = {
        turretBase: turretBaseGeo(), turretHead: turretHeadGeo(), pod: podGeo(), hoodBase: hoodBaseGeo(), hoodBarrel: hoodBarrelGeo(),
        dropBox: dropBoxGeo(), dropHatch: dropHatchGeo(), plough: ploughGeo(), spikeBar: spikeBarGeo(), hub: hubSpikeGeo(),
      };
    }
    return this.geos[name];
  }

  /** Show `L` on the garage car (null / empty = nothing). */
  show(visual: CarVisual | null, L: Readonly<MountLoadout> | null, paint: string): void {
    this.clear();
    if (!visual || !L) return;
    const empty = !L.hubs && !L.armour && L.roof === 'none' && L.hood === 'none' && L.rear === 'none' && L.front === 'none';
    if (empty) return;
    const root = visual.root;
    const f = this.frame;
    try {
      frameFromVisual(root, visual, f);
    } catch (err) {
      console.warn('[mounts] garage preview: measuring failed', err);
      return;
    }
    uPaint.value.set(paint);
    const mat = previewMat();
    const g = new THREE.Group();
    g.name = 'mounts-preview';
    const s = f.scale;
    const add = (geo: string | THREE.BufferGeometry, x: number, y: number, z: number, sx = s, sy = s, sz = s, q?: THREE.Quaternion) => {
      const m = new THREE.Mesh(typeof geo === 'string' ? this.geo(geo) : geo, mat);
      m.position.set(x, y, z);
      m.scale.set(sx, sy, sz);
      if (q) m.quaternion.copy(q);
      m.castShadow = true;
      g.add(m);
      return m;
    };
    if (L.roof === 'turret') {
      add('turretBase', f.roof.x, f.roof.y, f.roof.z);
      add('turretHead', f.roof.x, f.roof.y + TURRET_PIVOT * s, f.roof.z, s, s, s, new THREE.Quaternion().setFromEuler(new THREE.Euler(-0.12, 0.42, 0, 'YXZ')));
    } else if (L.roof === 'pod') add('pod', f.roof.x, f.roof.y, f.roof.z);
    if (L.hood === 'guns') {
      add('hoodBase', f.hood.x, f.hood.y, f.hood.z);
      for (const b of HOOD_BARRELS) add('hoodBarrel', f.hood.x + b[0] * s, f.hood.y + b[1] * s, f.hood.z + b[2] * s);
    }
    if (L.rear === 'mines') {
      add('dropBox', f.rear.x, f.rear.y, f.rear.z);
      add('dropHatch', f.rear.x + DROP_HINGE[0] * s, f.rear.y + DROP_HINGE[1] * s, f.rear.z + DROP_HINGE[2] * s);
    }
    if (L.front === 'plough') {
      const sx = THREE.MathUtils.clamp((f.halfW * 2 + MCFG.plough.extraWidth) / PLOUGH_W, 0.5, 4);
      const sy = ploughSY(f);
      add('plough', 0, 0, f.zf, sx, sy, sy);
    } else if (L.front === 'spikes') add('spikeBar', f.front.x, f.front.y, f.front.z, THREE.MathUtils.clamp((f.halfW * 2) / 1.9, 0.5, 4), s, s);
    if (L.hubs) {
      const ww = visual.dims.wheelWidth;
      const ks = THREE.MathUtils.clamp(visual.dims.wheelRadius / 0.34, 0.6, 4);
      for (const w of visual.wheels) {
        const p = w.pivot.position;
        const left = p.x >= 0;
        const q = new THREE.Quaternion().setFromAxisAngle(UP, left ? 0 : Math.PI);
        add('hub', p.x + (left ? 0.5 : -0.5) * ww, p.y, p.z, ks, ks, ks, q);
      }
    }
    if (L.armour) {
      try {
        this.armour = armourGeo(f);
        add(this.armour, 0, 0, 0, 1, 1, 1);
      } catch (err) {
        console.warn('[mounts] garage preview: armour failed', err);
      }
    }
    root.add(g);
    this.group = g;
  }

  clear(): void {
    if (this.group) {
      this.group.removeFromParent();
      this.group = null;
    }
    if (this.armour) {
      this.armour.dispose();
      this.armour = null;
    }
  }

  dispose(): void {
    this.clear();
    if (this.geos) for (const k in this.geos) this.geos[k].dispose();
    this.geos = null;
  }
}
