import * as THREE from 'three';
import { CONFIG } from '../../config';
import { libMaterial } from '../../core/materials';
import type { GameContext } from '../../game/contracts';
import { seaDepthAbs } from '../../terrain/gen/water';
import type { DestructibleHandle } from '../damage/types';
import { WC } from './config';
import type { FieldRec } from './Fields';
import { COL, GeoBuilder } from './rigGeometry';
import type { WildcatSystem } from './System';

/**
 * T7-N08 · the export pipeline: from the platform across the seabed toward the coast (O01 depth sampled every 50 m,
 * ≤ 15 km), one merged tube mesh shown only while the camera is under water (the T7-N04 subs see it), 6 valve nodes
 * that are D01 targets. A rupture sends up a column of gas: the BOILING SEA (froth disc + bubbles, buoyancy × 0.55
 * through `wildcat.aerated` in ShipFloat) whose gas can be lit (60 s of fire, no column).
 */

export class Pipeline {
  /** ABSOLUTE points (x, z) + seabed y */
  readonly px: number[] = [];
  readonly pz: number[] = [];
  readonly py: number[] = [];
  readonly valves: number[] = [];
  private group: THREE.Group | null = null;
  private geo: THREE.BufferGeometry | null = null;
  private handles: DestructibleHandle[] = [];
  private job: { cancel(): void } | null = null;
  private dead = false;

  constructor(private ctx: GameContext, private sys: WildcatSystem, private f: FieldRec) {
    let stage = 0;
    this.job = ctx.tasks.enqueue(
      'wildcat',
      () => {
        if (this.dead) return true;
        if (stage === 0) {
          this.trace();
          stage = 1;
          return false;
        }
        this.build();
        return true;
      },
      -1,
    );
  }

  /** march toward the world centre (the city coast) until the seabed rises out of the sea */
  private trace(): void {
    const f = this.f;
    const seed = CONFIG.game.seed;
    let dx = -f.ax, dz = -f.az;
    const L = Math.sqrt(dx * dx + dz * dz) || 1;
    dx /= L;
    dz /= L;
    let x = f.ax, z = f.az;
    for (let i = 0; i < 300; i++) {
      const d = seaDepthAbs(x, z, seed);
      this.px.push(x);
      this.pz.push(z);
      this.py.push(-Math.max(2, d) + 0.9);
      if (i > 4 && d < 3) break;
      // a gentle wander so it isn't ruler-straight
      const w = Math.sin(i * 0.13 + f.n) * 0.18;
      x += (dx - dz * w) * 50;
      z += (dz + dx * w) * 50;
    }
    const n = this.px.length;
    const at = [5, 12, Math.floor(n * 0.3), Math.floor(n * 0.5), Math.floor(n * 0.7), n - 3];
    for (const k of at) this.valves.push(Math.max(1, Math.min(n - 1, k)));
  }

  private build(): void {
    if (this.px.length < 2) return;
    const ctx = this.ctx;
    const f = this.f;
    const g = new GeoBuilder();
    for (let i = 0; i + 1 < this.px.length; i++) {
      g.beam(this.px[i] - f.ax, this.py[i], this.pz[i] - f.az, this.px[i + 1] - f.ax, this.py[i + 1], this.pz[i + 1] - f.az, 0.9, 6, (i & 1) ? COL.dark : COL.black);
    }
    // the riser up the jacket
    g.beam(0, this.py[0], 0, 0, 0, 0, 0.9, 6, COL.dark);
    for (const k of this.valves) {
      const x = this.px[k] - f.ax, y = this.py[k], z = this.pz[k] - f.az;
      g.box(x, y + 0.6, z, 2.2, 1.6, 2.2, COL.yellow);
      g.cyl(x, y + 2.2, z, y + 4.5, 0.5, 6, COL.red);
    }
    this.geo = g.build();
    const m = new THREE.Mesh(this.geo, libMaterial('vc.flat'));
    m.name = 'wildcat:pipeline';
    m.frustumCulled = false;
    const grp = new THREE.Group();
    grp.name = `wildcat:pipe:${f.id}`;
    grp.userData.owner = 'wildcat';
    const o = ctx.origin.offset;
    grp.position.set(f.ax - o.x, 0, f.az - o.z);
    grp.add(m);
    grp.visible = false;
    ctx.engine.scene.add(grp);
    this.group = grp;
    // D01 valves (a sub's torpedo, a depth charge, a bomb that reaches the seabed)
    const D = ctx.damage;
    if (D) {
      this.valves.forEach((k, vi) => {
        const h = D.register({
          kind: 'pipe', material: 'metal', center: new THREE.Vector3(this.px[k] - o.x, this.py[k] + 1, this.pz[k] - o.z), radius: 6, hp: WC.hpValve, owner: this,
          onHit: () => {},
          onDestroyed: () => this.sys.toast(this.rupture(vi)),
        });
        this.handles.push(h);
      });
    }
  }

  /** ABSOLUTE surface point above valve vi (null = not traced yet) */
  boilAbs(vi: number): { x: number; z: number } | null {
    const k = this.valves[vi];
    if (k === undefined) return null;
    _b.x = this.px[k];
    _b.z = this.pz[k];
    return _b;
  }

  rupture(vi: number): string {
    const f = this.f;
    const v = Math.max(0, Math.min(this.valves.length - 1, vi | 0));
    if (!this.valves.length) return 'error: the pipeline is still being laid';
    f.ruptured = true;
    f.valve = v;
    f.boilBurnT = 0;
    const b = this.boilAbs(v)!;
    const o = this.ctx.origin.offset;
    const p = new THREE.Vector3(b.x - o.x, 0, b.z - o.z);
    this.ctx.fx.splash?.({ position: p, velocity: new THREE.Vector3(0, -30, 0), size: 45 });
    this.ctx.fx.bubbles?.(p, 40);
    this.ctx.events.emit('wildcat.rupture', { field: f.id, position: p });
    this.sys.sound.shot('whump', p.distanceTo(this.ctx.engine.camera.position), 0.8);
    const d = Math.round(Math.sqrt((b.x - f.ax) ** 2 + (b.z - f.az) ** 2));
    return `🫧 ${f.name}: PIPELINE RUPTURED ${d} m out · the sea boils (90 m): ships lose their buoyancy in it · a spark lights the gas`;
  }

  update(_dt: number, _ox: number, _oz: number): void {
    const g = this.group;
    if (!g) return;
    const cam = this.ctx.engine.camera.position;
    g.visible = cam.y < 0 || this.ctx.game.mode === 'sub';
  }

  dispose(): void {
    this.dead = true;
    this.job?.cancel();
    for (const h of this.handles) h.unregister();
    this.handles.length = 0;
    this.group?.removeFromParent();
    this.geo?.dispose();
    this.group = null;
  }
}

const _b = { x: 0, z: 0 };
