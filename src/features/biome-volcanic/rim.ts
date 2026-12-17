import * as THREE from 'three';
import { reportError } from '../../core/debugOverlay';
import { libMaterial } from '../../core/materials';
import { G, RAPIER as R, groups } from '../../core/Physics';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import { newInfo, sampleTerrain } from '../../terrain/gen/height';
import { CONFIG } from '../../config';
import type { DestructibleHandle } from '../damage/types';
import type { VolcanoRecord } from './volcanoes';

/**
 * B09 · the rim observatory: on the crater lip of the nearest big volcano (at its low breach, where `volcano.rim` drops
 * you), a lava-viewing PLATFORM cantilevered over the crater (deck, railings, warning lamps glowing at night) next to a
 * small OBSERVATORY hut with a white dome and an antenna. Built within 2.5 km of it, dropped beyond 4 km. ONE merged
 * mesh (vertex colours, emissive lamps through the shared glow trick: a second tiny mesh is not needed: lamp faces use
 * a near-white colour that the night bloom picks up). D01-destructible: hit it hard and the whole thing TIPS OVER THE
 * LIP and plunges 250 m into the lava lake (a fiery splash at the bottom).
 */

const INFO = newInfo();
const ground = (ax: number, az: number): number => sampleTerrain(ax, az, INFO, CONFIG.game.seed);
const _p = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _ax = new THREE.Vector3();

export class RimObservatory {
  private mesh: THREE.Mesh | null = null;
  private geo: THREE.BufferGeometry | null = null;
  private recId = '';
  private bodies: number[] = [];
  private handle: DestructibleHandle | null = null;
  /** ABSOLUTE pivot on the lip + the inward unit (toward the crater) */
  private px = 0;
  private py = 0;
  private pz = 0;
  private ix = 0;
  private iz = 0;
  private lavaY = 0;
  private fallT = -1;
  private splashed = false;
  private checkT = 0;
  private queue: (() => void)[] = [];
  /** volcanoes whose observatory went into the lake (until a world restore) */
  private readonly fallen = new Set<string>();
  falls = 0;

  constructor(private readonly ctx: GameContext) {}

  warm(): void {
    warmMaterials(this.ctx, [{ material: libMaterial('vc.flat', this.ctx) }]);
  }

  update(dt: number, rec: VolcanoRecord | null, breach: number, fx: number, fz: number): void {
    if (this.queue.length) {
      const q = this.queue.splice(0, this.queue.length);
      for (const f of q) f();
    }
    this.checkT -= dt;
    if (this.checkT <= 0) {
      this.checkT = 1;
      const valid = rec && !rec.blown && !this.fallen.has(rec.id);
      const rx = valid ? rec.ax + Math.cos(breach) * (rec.craterR + 18) : 0;
      const rz = valid ? rec.az + Math.sin(breach) * (rec.craterR + 18) : 0;
      const d = valid ? Math.sqrt((rx - fx) ** 2 + (rz - fz) ** 2) : Infinity;
      // the summit blew: the observatory goes down with it
      if (this.mesh && this.fallT < 0 && rec && rec.id === this.recId && rec.blown) {
        this.lavaY = rec.lavaY;
        this.tip();
      }
      if (this.mesh && this.fallT < 0 && (!valid || rec.id !== this.recId || d > 4000)) this.drop();
      if (!this.mesh && valid && d < 2500) {
        try {
          this.build(rec, breach);
        } catch (err) {
          reportError('[volcanoes] rim observatory failed', err);
          this.drop();
        }
      }
    }
    if (this.fallT >= 0) this.fall(dt);
  }

  private build(rec: VolcanoRecord, breach: number): void {
    const ctx = this.ctx;
    const off = ctx.origin.offset;
    this.recId = rec.id;
    this.fallT = -1;
    this.splashed = false;
    // inward unit (toward the crater centre) and the lip point
    const ix = -Math.cos(breach);
    const iz = -Math.sin(breach);
    const lx = rec.ax + Math.cos(breach) * rec.craterR;
    const lz = rec.az + Math.sin(breach) * rec.craterR;
    const ly = ground(lx, lz);
    this.px = lx;
    this.py = ly;
    this.pz = lz;
    this.ix = ix;
    this.iz = iz;
    this.lavaY = rec.lavaY;
    const yaw = Math.atan2(ix, iz);
    const parts: { g: THREE.BufferGeometry; c: number }[] = [];
    // local frame: +Z = toward the crater (over the lip), +X = right; origin = the lip at ground level
    const add = (g: THREE.BufferGeometry, x: number, y: number, z: number, c: number): void => {
      g.translate(x, y, z);
      parts.push({ g, c });
    };
    const deckY = 1.2;
    // the cantilevered deck (8 m over the lip), railings, posts down to the slope
    add(new THREE.BoxGeometry(16, 0.5, 22), 0, deckY, 3, 0x5a5048);
    for (const sx of [-7.6, 7.6]) {
      add(new THREE.BoxGeometry(0.12, 1.1, 22), sx, deckY + 0.8, 3, 0xd8452f);
      add(new THREE.BoxGeometry(0.1, 0.1, 22), sx, deckY + 1.35, 3, 0xe8e2d8);
    }
    add(new THREE.BoxGeometry(16, 1.1, 0.12), 0, deckY + 0.8, 14, 0xd8452f);
    add(new THREE.BoxGeometry(16, 0.1, 0.1), 0, deckY + 1.35, 14, 0xe8e2d8);
    for (const sx of [-6.5, 6.5]) for (const sz of [-6, 0]) add(new THREE.BoxGeometry(0.5, 7, 0.5), sx, deckY - 3.5, sz, 0x3a3634);
    // diagonal struts under the overhang
    for (const sx of [-6.5, 6.5]) {
      const st = new THREE.BoxGeometry(0.35, 0.35, 13);
      st.rotateX(-0.5);
      add(st, sx, deckY - 3.2, 6.5, 0x3a3634);
    }
    // warning lamps at the deck's far corners (glow at night: near-white faces)
    for (const sx of [-7.6, 7.6]) add(new THREE.SphereGeometry(0.28, 6, 4), sx, deckY + 1.7, 14, 0xfff0c0);
    // the observatory hut behind the deck: walls, roof, white dome, antenna, a lit window
    add(new THREE.BoxGeometry(9.4, 6, 7.4), 0, -3, -12, 0x2e2a2c);
    add(new THREE.BoxGeometry(9, 4, 7), 0, 2, -12, 0xb8b4ac);
    add(new THREE.BoxGeometry(9.6, 0.4, 7.6), 0, 4.2, -12, 0x5a5a60);
    const dome = new THREE.SphereGeometry(2.6, 12, 6, 0, Math.PI * 2, 0, Math.PI / 2);
    add(dome, -1.6, 4.4, -12, 0xf2f0ec);
    add(new THREE.CylinderGeometry(0.06, 0.06, 7, 4), 3.2, 7.8, -13.5, 0x8a8a90);
    add(new THREE.BoxGeometry(2.4, 1.1, 0.1), 1.6, 2.4, -8.45, 0xffd890);
    // merge (non-indexed, vertex colours), rotate to the bearing, place LOCAL
    let n = 0;
    const flat = parts.map((p) => ({ g: p.g.index ? p.g.toNonIndexed() : p.g, c: p.c }));
    for (const p of flat) n += p.g.getAttribute('position').count;
    const pos = new Float32Array(n * 3);
    const col = new Float32Array(n * 3);
    const c = new THREE.Color();
    let o = 0;
    for (let k = 0; k < flat.length; k++) {
      const P = flat[k].g.getAttribute('position');
      c.setHex(flat[k].c);
      for (let i = 0; i < P.count; i++, o++) {
        pos[o * 3] = P.getX(i);
        pos[o * 3 + 1] = P.getY(i);
        pos[o * 3 + 2] = P.getZ(i);
        col[o * 3] = c.r;
        col[o * 3 + 1] = c.g;
        col[o * 3 + 2] = c.b;
      }
      if (flat[k].g !== parts[k].g) flat[k].g.dispose();
      parts[k].g.dispose();
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
    geo.computeVertexNormals();
    this.geo = geo;
    const mesh = new THREE.Mesh(geo, libMaterial('vc.flat', ctx));
    mesh.name = 'volcanoes.observatory';
    mesh.userData.owner = 'volcanoes';
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.position.set(lx - off.x, ly, lz - off.z);
    mesh.rotation.order = 'YXZ';
    mesh.rotation.y = yaw;
    ctx.engine.scene.add(mesh);
    this.mesh = mesh;
    // colliders: the deck and the hut (fixed)
    try {
      _q.setFromAxisAngle(_ax.set(0, 1, 0), yaw);
      const rot = { x: _q.x, y: _q.y, z: _q.z, w: _q.w };
      const W = ctx.physics.world;
      const body = W.createRigidBody(R.RigidBodyDesc.fixed().setTranslation(lx - off.x, ly, lz - off.z).setRotation(rot));
      const deck = W.createCollider(R.ColliderDesc.cuboid(8, 0.25, 11).setTranslation(0, deckY, 3).setCollisionGroups(groups(G.WORLD)), body);
      const hut = W.createCollider(R.ColliderDesc.cuboid(4.5, 2, 3.5).setTranslation(0, 2, -12).setCollisionGroups(groups(G.WORLD)), body);
      ctx.physics.tag(deck, { kind: 'building', material: 'metal' });
      ctx.physics.tag(hut, { kind: 'building', material: 'concrete' });
      this.bodies.push(body.handle);
      const dmg = ctx.damage;
      if (dmg) {
        _p.set(lx - off.x + ix * 0, ly + 3, lz - off.z);
        this.handle = dmg.register({
          kind: 'structure',
          material: 'metal',
          center: _p,
          half: new THREE.Vector3(8, 4, 14),
          yaw,
          hp: 260,
          height: 9,
          colliders: [deck.handle, hut.handle],
          owner: this,
          onHit: () => {},
          onDestroyed: () => this.queue.push(() => this.tip()),
          onRestore: () => {},
        });
      }
    } catch (err) {
      reportError('[volcanoes] observatory colliders failed', err);
    }
  }

  /** It goes over the lip: colliders off, then the plunge (`fall`). */
  tip(): void {
    if (!this.mesh || this.fallT >= 0) return;
    this.fallT = 0;
    this.falls++;
    this.fallen.add(this.recId);
    this.dropBodies();
    this.ctx.events.emit('toast', { text: '🌋 The observatory tips into the crater', ms: 2000 });
  }

  private fall(dt: number): void {
    const m = this.mesh;
    if (!m) return;
    const ctx = this.ctx;
    this.fallT += dt;
    const t = this.fallT;
    const off = ctx.origin.offset;
    // pitch over the lip (about the local X axis at the lip), then slide / fall down the inner wall to the lake
    const pitch = Math.min(1.25, t * t * 0.9);
    const drop = t < 1.2 ? 0 : 0.5 * 9.8 * (t - 1.2) * (t - 1.2);
    const along = t < 1.2 ? 0 : Math.min(200, 18 * (t - 1.2) + 4 * (t - 1.2) * (t - 1.2));
    const y = Math.max(this.lavaY - 6, this.py - drop);
    m.position.set(this.px + this.ix * along - off.x, y, this.pz + this.iz * along - off.z);
    m.rotation.x = pitch;
    if (Math.random() < dt * 6) {
      _p.set(m.position.x, m.position.y + 2, m.position.z);
      ctx.fx.smoke(_p, 1.5);
    }
    if (!this.splashed && y <= this.lavaY - 5.5) {
      this.splashed = true;
      _p.set(m.position.x, this.lavaY + 2, m.position.z);
      ctx.fx.explosionEx?.({ position: _p, radius: 18, kind: 'impact', nearSurface: 'ground', light: true });
      ctx.fx.fuelFire?.({ position: _p, size: 12, duration: 8, onWater: false });
    }
    if (this.splashed && t > 2) {
      // swallowed by the lake: it sinks out of sight
      m.position.y -= dt * 1.5;
      if (m.position.y < this.lavaY - 30) this.drop();
    }
  }

  private dropBodies(): void {
    for (const bh of this.bodies) {
      const b = this.ctx.physics.world.getRigidBody(bh);
      if (b) this.ctx.physics.removeBody(b);
    }
    this.bodies.length = 0;
  }

  drop(): void {
    this.handle?.unregister();
    this.handle = null;
    this.dropBodies();
    this.mesh?.removeFromParent();
    this.geo?.dispose();
    this.mesh = null;
    this.geo = null;
    this.recId = '';
    this.fallT = -1;
    this.queue.length = 0;
  }

  /** World restore: the observatories stand again. */
  restore(): void {
    this.fallen.clear();
    this.drop();
    this.checkT = 0;
  }

  stats(): Record<string, unknown> {
    return { built: !!this.mesh, falling: this.fallT >= 0, falls: this.falls };
  }
}
