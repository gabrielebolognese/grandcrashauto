import * as THREE from 'three';
import { CONFIG } from '../config';
import type { RingMesh } from './gen/ring';
import { KEY_RING, type WorkerPool } from './WorkerPool';
import { modsTouchRing, modsVersion } from './gen/mods';
import { len2 } from '../core/math';

/**
 * W04 · Horizon ring (was the distant mountain ring): ONE low-poly polar band from just inside the loaded tiles
 * (view distance × 0.92, tucked under them) to the horizon distance (18–90 km), seas and lakes included, regenerated
 * in a worker when the camera moves `ring.rebuildDistance` or the view / horizon distance changes a lot. Drawn with
 * the terrain material (same shading, ground styles, snow line, haze and far squash as the tiles): 1 draw call.
 */
export class HorizonRing {
  readonly mesh: THREE.Mesh;
  private cx = 1e18;
  private cz = 1e18;
  private rIn = 0;
  private rOut = 0;
  private pendingKey = -1;
  private pendingStr = '';
  private gen = 0;
  /** T5 hook (FR-0010): runtime modifiers (gen/mods.ts) in the drawn ring; a new far volcano / crater = a new ring. */
  private builtV = 0;
  /** The newest version already looked at, and what that look said. */
  private seenV = 0;
  private outdated = false;
  private quietAt = 0;
  private forceAt = 0;
  private reqV = 0;
  /** Debug / gca: last built band. */
  readonly stats = { rIn: 0, rMid: 0, rOut: 0, tris: 0, builds: 0 };

  constructor(material: THREE.Material, private pool: WorkerPool) {
    const g = new THREE.BufferGeometry();
    // placeholder geometry with the full attribute set (compiles the program during warm-up)
    g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(9), 3));
    g.setAttribute('color', new THREE.BufferAttribute(new Uint8Array(9), 3, true));
    g.setAttribute('aSnow', new THREE.BufferAttribute(new Uint8Array(6), 2, true));
    g.setAttribute('aStyle', new THREE.BufferAttribute(new Uint8Array([0, 255, 128, 0, 255, 128, 0, 255, 128]), 3, true));
    g.setAttribute('normal', new THREE.BufferAttribute(new Float32Array([0, 1, 0, 0, 1, 0, 0, 1, 0]), 3));
    g.setIndex([0, 1, 2]);
    this.mesh = new THREE.Mesh(g, material);
    this.mesh.name = 'terrain.ring';
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = -2;
    this.mesh.receiveShadow = false;
    this.mesh.castShadow = false;
  }

  /** W03: rebuild at the next update (a forced biome changed the land). */
  invalidate(): void {
    this.cx = 1e18;
    this.cz = 1e18;
    this.pendingStr = '';
  }

  /** T5 hook (FR-0010): still to come: no ring for this place yet, or the land changed on the horizon since it was built. */
  get stale(): boolean {
    return this.cx > 1e17 || this.outdated || (this.pendingKey >= 0 && this.pool.isPending(this.pendingKey));
  }

  /**
   * T5 hook (FR-0010): the land on the horizon changed (a volcano rose, a caldera fell in) and has been still for 0.7 s (or
   * keeps changing for 4 s): build again. The old ring stays drawn until the new one is there.
   */
  private changed(): boolean {
    const v = modsVersion();
    const now = performance.now();
    if (v !== this.seenV) {
      this.seenV = v;
      const was = this.outdated;
      this.outdated = modsTouchRing(this.builtV, this.cx, this.cz, this.rIn, this.rOut, 150, 20);
      if (!this.outdated) return false;
      this.quietAt = now + 700;
      if (!was) this.forceAt = now + 4000;
    }
    if (!this.outdated) return false;
    if (this.reqV > this.builtV && this.pool.isPending(this.pendingKey)) return true; // on its way: keep asking for it
    if (now < this.quietAt && now < this.forceAt) return false;
    this.reqV = v;
    this.forceAt = now + 4000;
    return true;
  }

  /** cam ABSOLUTE; `horizon` = the horizon distance (m). Requests a rebuild when needed. */
  update(camX: number, camZ: number, viewDist: number, horizon: number): void {
    const R = CONFIG.terrain.ring;
    const rIn = viewDist * 0.92;
    const rMid = Math.max(R.outer, viewDist * 3.2);
    const rOut = CONFIG.terrain.horizon.on ? Math.max(rMid, horizon) : rMid;
    const moved = len2(camX - this.cx, camZ - this.cz);
    const need = moved > R.rebuildDistance || Math.abs(rIn - this.rIn) > this.rIn * 0.18 || Math.abs(rOut - this.rOut) > this.rOut * 0.15;
    if (!this.changed() && !need) return;
    // snap the centre to a coarse grid so requests are stable while moving
    const snap = 256;
    const cx = Math.round(camX / snap) * snap;
    const cz = Math.round(camZ / snap) * snap;
    const rq = Math.round(rIn / 50) * 50;
    const mq = Math.round(rMid / 250) * 250;
    const oq = Math.round(rOut / 1000) * 1000;
    const str = `r${cx}:${cz}:${rq}:${oq}:${this.reqV}`; // FR-0010: + the modifiers it must show
    if (str !== this.pendingStr) {
      this.pendingStr = str;
      this.gen++;
      this.pendingKey = KEY_RING + this.gen;
    }
    this.pool.want(this.pendingKey, 900, () => ({ type: 'ring', cx, cz, rIn: rq, rMid: mq, rOut: Math.max(mq, oq), segments: R.segments, rings: R.rings, outerRings: R.outerRings }));
  }

  onRing(key: number, d: RingMesh, offX: number, offZ: number, modV = modsVersion()): void {
    if (key !== this.pendingKey) return;
    this.builtV = modV;
    this.outdated = false;
    this.seenV = modV; // a newer change is looked at again on the next update
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(d.positions, 3));
    g.setAttribute('color', new THREE.BufferAttribute(d.colors, 3, true));
    g.setAttribute('aSnow', new THREE.BufferAttribute(d.snow, 2, true));
    g.setAttribute('aStyle', new THREE.BufferAttribute(d.style, 3, true));
    g.setIndex(new THREE.BufferAttribute(d.index, 1));
    g.computeVertexNormals(); // smooth shading (user request: the faceted mountains looked low quality)
    g.boundingSphere = new THREE.Sphere(new THREE.Vector3(), d.rOut);
    this.mesh.geometry.dispose();
    this.mesh.geometry = g;
    this.mesh.position.set(d.cx - offX, 0, d.cz - offZ);
    this.cx = d.cx;
    this.cz = d.cz;
    this.rIn = d.rIn;
    this.rOut = d.rOut;
    const S = this.stats;
    S.rIn = d.rIn;
    S.rMid = d.rMid;
    S.rOut = d.rOut;
    S.tris = d.indexCount / 3;
    S.builds++;
  }

  dispose(): void {
    this.mesh.geometry.dispose();
  }
}
