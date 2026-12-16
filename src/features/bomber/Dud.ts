import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type { GameContext } from '../../game/contracts';
import { sharedBasic, sharedStandard } from '../../core/materials';
import { warmMaterials } from '../../core/warm';
import type { Weapons } from '../weapons/Weapons';
import type { WeaponDef } from '../weapons/types';
import type { StrikeSound } from '../airstrikes/sound';
import { len3 } from '../../core/math';
import { BCFG } from './config';
import { BOMB250 } from './defs';

/** The dud's own blast: one bomb, the big look (it was worth the wait). */
const DUD_BLAST: WeaponDef = { ...BOMB250, id: 'bomb250dudBlast', hit: { kind: 'explosion', radius: 26, impulse: 32000, fx: 'huge', dp: 320 } };

export interface DudState {
  /** ABSOLUTE x / z, LOCAL y of the impact. */
  ax: number;
  ay: number;
  az: number;
  /** s since it landed, its fuse. */
  t: number;
  fuse: number;
  mesh: THREE.Group;
  lamp: THREE.Mesh;
  nextBeep: number;
  gone: boolean;
}

/**
 * P06 · THE DUD: the last bomb of every run sticks nose-first in the road at an angle, its tail light blinking, a tick
 * that speeds up… and goes off `dudFuseS` s after landing (when the BOMBER CAM — or you — came in close to look).
 * One shared merged geometry (body, nose, 4 fins, band) + a lamp sphere: 2 draws per dud, ≤ 2 duds at once.
 */
export class Duds {
  readonly list: DudState[] = [];
  private geo: THREE.BufferGeometry | null = null;
  private lampGeo: THREE.BufferGeometry | null = null;
  exploded = 0;

  constructor(private ctx: GameContext, private sound: StrikeSound) {}

  init(): void {
    const ctx = this.ctx;
    try {
      warmMaterials(ctx, [{ material: this.bodyMat() }, { material: this.lampMat() }]);
    } catch {
      /* optional */
    }
  }

  private bodyMat(): THREE.Material {
    return sharedStandard({ color: 0x59604c, roughness: 0.55, metalness: 0.35 });
  }

  private lampMat(): THREE.Material {
    return sharedBasic({ color: 0xff3b2f });
  }

  private geometry(): THREE.BufferGeometry {
    if (this.geo) return this.geo;
    // along +Y = the tail (the nose points down −Y into the road)
    const parts: THREE.BufferGeometry[] = [];
    const body = new THREE.CylinderGeometry(0.29, 0.29, 1.5, 14, 1);
    body.translate(0, 0.35, 0);
    parts.push(body);
    const nose = new THREE.ConeGeometry(0.29, 0.6, 14, 1);
    nose.rotateX(Math.PI);
    nose.translate(0, -0.7, 0);
    parts.push(nose);
    const tail = new THREE.CylinderGeometry(0.12, 0.29, 0.55, 12, 1);
    tail.translate(0, 1.37, 0);
    parts.push(tail);
    const band = new THREE.CylinderGeometry(0.3, 0.3, 0.08, 14, 1);
    band.translate(0, 0.9, 0);
    parts.push(band);
    for (let k = 0; k < 4; k++) {
      const fin = new THREE.BoxGeometry(0.03, 0.5, 0.42);
      fin.translate(0, 1.42, 0.3);
      fin.rotateY((k * Math.PI) / 2);
      parts.push(fin);
    }
    const merged = mergeGeometries(parts, false);
    if (merged) for (const g of parts) g.dispose();
    this.geo = merged ?? body;
    this.lampGeo = new THREE.SphereGeometry(0.07, 8, 6);
    return this.geo;
  }

  /** A dud landed at ABSOLUTE (ax, az), LOCAL y, falling along (dx, dz). */
  add(ax: number, ay: number, az: number, dx: number, dz: number): DudState | null {
    const { ctx } = this;
    if (this.list.length >= 3) this.detonate(this.list[0]);
    const off = ctx.origin.offset;
    const g = new THREE.Group();
    g.name = 'bomber-dud';
    g.userData.owner = 'bomber';
    const m = new THREE.Mesh(this.geometry(), this.bodyMat());
    m.castShadow = true;
    g.add(m);
    const lamp = new THREE.Mesh(this.lampGeo!, this.lampMat());
    lamp.position.set(0, 1.66, 0);
    g.add(lamp);
    // nose buried 0.55 m, leaning back toward where it came from (~28° off vertical), a little random roll
    g.position.set(ax - off.x, ay - 0.15, az - off.z);
    const yaw = Math.atan2(dx, dz);
    g.rotation.set(0, yaw, 0, 'YXZ');
    g.rotateX(-0.49);
    g.rotateY(Math.random() * Math.PI);
    g.translateY(-0.2);
    ctx.engine.scene.add(g);
    const d: DudState = { ax, ay, az, t: 0, fuse: BCFG.run.dudFuseS, mesh: g, lamp, nextBeep: 0.6, gone: false };
    this.list.push(d);
    ctx.fx.dust?.(g.position, 0.8);
    ctx.events.emit('toast', { text: '⏱ The last bomb didn\'t go off… yet', ms: 2000 });
    return d;
  }

  update(dt: number): void {
    for (let i = this.list.length - 1; i >= 0; i--) {
      const d = this.list[i];
      d.t += dt;
      // the tick speeds up: 1 s → 0.12 s between beeps over the fuse
      const k = Math.min(1, d.t / d.fuse);
      const gap = THREE.MathUtils.lerp(1.0, 0.12, k * k);
      d.nextBeep -= dt;
      if (d.nextBeep <= 0) {
        d.nextBeep = gap;
        d.lamp.visible = true;
        const cam = this.ctx.engine.camera.position;
        const p = d.mesh.position;
        if (len3(cam.x - p.x, cam.y - p.y, cam.z - p.z) < 160) this.sound.beep(false);
      } else if (d.nextBeep < gap * 0.55) d.lamp.visible = false;
      if (d.t >= d.fuse) this.detonate(d);
    }
  }

  /** Off it goes (also when a 4th dud lands, or the world is cleaned up). */
  detonate(d: DudState, quiet = false): void {
    const i = this.list.indexOf(d);
    if (i >= 0) this.list.splice(i, 1);
    if (d.gone) return;
    d.gone = true;
    const { ctx } = this;
    const p = d.mesh.position.clone();
    d.mesh.removeFromParent();
    if (quiet) return;
    this.exploded++;
    p.y += 0.6;
    (ctx.weapons as Weapons | undefined)?.damage({ position: p, radius: DUD_BLAST.hit.radius, impulse: DUD_BLAST.hit.impulse, kind: 'explosion', source: 'bomber.dud' }, DUD_BLAST);
    const cam = ctx.engine.camera.position;
    if (len3(cam.x - p.x, cam.y - p.y, cam.z - p.z) < 220) ctx.game.slowMo(0.3, 1.1);
    ctx.events.emit('bomber.run', { phase: 'dud', id: 0, name: 'dud', bombs: 0 });
  }

  /** The newest ticking dud (BOMBER CAM's last shot), or null. */
  latest(): DudState | null {
    return this.list.length ? this.list[this.list.length - 1] : null;
  }

  clear(): void {
    while (this.list.length) this.detonate(this.list[0], true);
  }

  dispose(): void {
    this.clear();
    this.geo?.dispose();
    this.lampGeo?.dispose();
    this.geo = null;
    this.lampGeo = null;
  }
}
