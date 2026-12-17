import RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { G, groups } from '../../core/Physics';
import { InstancedPool } from '../../core/InstancedPool';
import { libMaterial } from '../../core/materials';
import type { DamageKind, DestructibleHandle } from '../damage/types';
import { YARD } from './config';
import { drumGeo } from './geo';
import type { Site } from './Site';
import type { YardSystem } from './YardSystem';

interface Drum {
  slot: number;
  coll: RAPIER.Collider | null;
  handle: DestructibleHandle | null;
  u: number;
  v: number;
  color: number;
  /** Game-time countdown to the cook-off (−1 = none). */
  fuse: number;
}

interface XState {
  drums: Drum[];
  burnT: number;
  fireT: number;
  plume: number;
}

const DRUM_COLORS = [0xd9473a, 0x3a64b8, 0xffc93c, 0x4f9a5a, 0xa5582f, 0xd9473a];
const _p = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _m = new THREE.Matrix4();
const _s = new THREE.Vector3(1, 1, 1);
const _c = new THREE.Color();
const UP = new THREE.Vector3(0, 1, 0);

/**
 * T6-N01 · Yard extras: the tyre mountain (X / a fire or explosion hit / `yard tyres` lights it: flames all over the
 * heap for minutes and a black column 300 m high lit orange from below) and the rusty fuel drums (D01 destructibles,
 * instanced; past 70 % damage they cook off 0.3–0.8 s later and chain through the row). TODO: the magnet crane.
 */
export class Extras {
  drums: InstancedPool | null = null;
  private readonly st = new Map<Site, XState>();

  constructor(private sys: YardSystem) {}

  init(): void {
    const ctx = this.sys.ctx;
    this.drums = new InstancedPool({ owner: 'scrapyard', name: 'scrapyard.drums', geometry: drumGeo(), material: libMaterial('vc.glossy'), capacity: 120, colors: true, castShadow: true, maxDistance: 600, ctx });
    ctx.engine.scene.add(this.drums.object);
  }

  siteBuilt(s: Site): void {
    const x: XState = { drums: [], burnT: 0, fireT: 0, plume: 0 };
    this.st.set(s, x);
    const L = s.layout;
    if (!L) return;
    let k = 0;
    for (const d of L.drums) x.drums.push({ slot: -1, coll: null, handle: null, u: d.u, v: d.v, color: DRUM_COLORS[k++ % DRUM_COLORS.length], fuse: -1 });
    for (const d of x.drums) this.placeDrum(s, d);
  }

  siteGone(s: Site): void {
    const x = this.st.get(s);
    if (!x) return;
    for (const d of x.drums) this.removeDrum(d);
    this.st.delete(s);
  }

  private placeDrum(s: Site, d: Drum): void {
    const ctx = this.sys.ctx;
    const pool = this.drums;
    if (!pool) return;
    if (d.slot < 0) {
      s.toWorld(d.u, 0, d.v, _p);
      _q.setFromAxisAngle(UP, Math.random() * 6.28);
      d.slot = pool.add(_m.compose(_p, _q, _s), _c.setHex(d.color));
    }
    if (!d.coll) {
      s.toWorld(d.u, 0.44, d.v, _p);
      d.coll = ctx.physics.world.createCollider(RAPIER.ColliderDesc.cylinder(0.44, 0.3).setTranslation(_p.x, _p.y, _p.z).setCollisionGroups(groups(G.WORLD, G.ALL)));
      ctx.physics.tag(d.coll, { kind: 'staticProp', material: 'metal' });
    }
    const dmg = ctx.damage;
    if (dmg && !d.handle) {
      s.toWorld(d.u, 0.45, d.v, _p);
      d.handle = dmg.register({
        kind: 'prop', material: 'metal', center: _p, radius: 0.5, hp: YARD.drumHp, owner: d,
        explodes: { radius: YARD.drumBlastR, impulse: 9, delay: [0.3, 0.8], ignite: 0.6 },
        onHit: (h) => {
          // badly holed: it cooks off on its own a moment later (the chain through the row)
          if (!h.dead && d.fuse < 0 && h.hp < YARD.drumHp * 0.3) d.fuse = 0.3 + Math.random() * 0.5;
        },
        onDestroyed: () => this.drumGone(d),
        onRestore: () => this.placeDrum(s, d),
      });
      if (d.coll) d.handle.bindCollider(d.coll.handle);
    }
  }

  private drumGone(d: Drum): void {
    if (d.slot >= 0) this.drums?.remove(d.slot);
    d.slot = -1;
    this.sys.ctx.physics.removeCollider(d.coll);
    d.coll = null;
    d.fuse = -1;
  }

  private removeDrum(d: Drum): void {
    this.drumGone(d);
    try {
      d.handle?.unregister();
    } catch {
      /* damage gone */
    }
    d.handle = null;
  }

  restore(s: Site): void {
    const x = this.st.get(s);
    if (!x) return;
    for (const d of x.drums) {
      d.fuse = -1;
      if (d.handle?.dead) d.handle.restore();
      this.placeDrum(s, d);
    }
  }

  /** A D01 hit landed in the yard: fire / blasts near the tyre mountain light it. */
  blast(s: Site, p: THREE.Vector3, r: number, kind: DamageKind): void {
    const L = s.layout;
    if (!L || (kind !== 'explosion' && kind !== 'beam')) return;
    s.toWorld(L.tyres.u, L.tyres.h * 0.4, L.tyres.v, _p);
    if (_p.distanceTo(p) < L.tyres.r + r) this.ignite(s);
  }

  /** Light the tyre mountain of a site. */
  ignite(s: Site): boolean {
    const x = this.st.get(s);
    const L = s.layout;
    if (!x || !L || x.burnT > 0) return false;
    const ctx = this.sys.ctx;
    x.burnT = YARD.tyreBurnS;
    x.fireT = 0;
    const T = L.tyres;
    try {
      s.toWorld(T.u, 0, T.v, _p);
      x.plume = ctx.fx.plume?.({ position: _p, kind: 'smoke', height: 300, width: 70, life: YARD.tyreBurnS, glow: 0.9, source: 'scrapyard.tyres' }) ?? 0;
      for (let i = 0; i < 7; i++) {
        const a = (i / 7) * Math.PI * 2;
        const t = i === 0 ? 0 : 0.35 + (i % 3) * 0.2;
        s.toWorld(T.u + Math.cos(a) * T.r * t, T.h * (1 - t) + 0.3, T.v + Math.sin(a) * T.r * t, _p);
        ctx.fx.fuelFire?.({ position: _p, size: i === 0 ? 6 : 3.5, duration: YARD.tyreBurnS, onWater: false });
      }
    } catch {
      /* fx */
    }
    ctx.events.emit('toast', { text: '🔥 the tyre mountain is burning' });
    return true;
  }

  /** `yard drums`: the first drum of the row goes, the rest chain. */
  cookOff(s: Site): string {
    const x = this.st.get(s);
    const d = x?.drums.find((k) => k.handle && !k.handle.dead);
    if (!d || !d.handle) return 'no drums left (yard list; restore with cleanup)';
    d.handle.kill();
    return `the fuel drums at ${s.name} are cooking off`;
  }

  /** Car-mode F near the crane cab (TODO: the yard magnet crane). */
  interact(_p: THREE.Vector3): boolean {
    return false;
  }

  update(dt: number): void {
    const ctx = this.sys.ctx;
    const sites = this.sys.list;
    for (let si = 0; si < sites.length; si++) {
      const s = sites[si];
      const x = this.st.get(s);
      if (!x) continue;
      for (const d of x.drums) {
        if (d.fuse < 0) continue;
        d.fuse -= dt;
        if (d.fuse <= 0) {
          d.fuse = -1;
          if (d.handle && !d.handle.dead) d.handle.kill();
        }
      }
      if (x.burnT > 0) {
        x.burnT -= dt;
        // the fire's orange underglow on the smoke (a borrowed pooled fx light)
        const L = s.layout;
        if (L && s.dist < 700) {
          s.toWorld(L.tyres.u, L.tyres.h * 0.6, L.tyres.v, _p);
          const fl = 0.8 + Math.sin(performance.now() * 0.013) * 0.15 + Math.random() * 0.1;
          ctx.fx.borrowLight?.(_p.x, _p.y, _p.z, 9 * fl * Math.min(1, x.burnT / 10), 1, 0.45, 0.15, 60);
        }
      }
    }
  }

  dispose(): void {
    for (const s of [...this.st.keys()]) this.siteGone(s);
    this.drums?.object.removeFromParent();
    this.drums?.dispose();
    this.drums = null;
  }
}
