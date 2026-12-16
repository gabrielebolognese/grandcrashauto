import * as THREE from 'three';
import { G, RAPIER, groups } from '../../core/Physics';
import { reportError } from '../../core/debugOverlay';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import type { SpawnHandle } from '../../game/registry';
import type { Collapse } from './Collapse';
import type { Structure } from './Structure';
import { len2 } from '../../core/math';

const CAP = 256;
const _m = new THREE.Matrix4();
const _s = new THREE.Matrix4();
const _c = new THREE.Color();
const _v = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _sc = new THREE.Vector3();
const ZERO = new THREE.Matrix4().makeScale(0, 0, 0);

export interface Bridge {
  st: Structure;
  /** segment → instance slot (-1 = not drawn: abutments). */
  slots: Int32Array;
  /** segment → full box size (m). */
  size: Float32Array;
  nDeck: number;
  nPier: number;
  body: RAPIER.RigidBody | null;
  alive: boolean;
  pos: THREE.Vector3;
  handle: SpawnHandle;
}

/**
 * D03 demo of the `chain()` builder: `collapse.bridge`, a concrete viaduct on piers (spans of ~36 m, 16 m up) with a
 * few parked cars on its deck. Blow a pier and both spans on it swing down about their other pier, cars and all;
 * blow two neighbours and the span between them drops flat. One InstancedMesh (unit box, asphalt top) for every bridge
 * piece, a fixed body of cuboids per bridge (deck tagged as road: drivable).
 */
export class Bridges {
  private root = new THREE.Group();
  private mesh: THREE.InstancedMesh | null = null;
  private free: number[] = [];
  private used = 0;
  private list: Bridge[] = [];
  private dirty = false;

  constructor(private ctx: GameContext, private sys: Collapse) {}

  get count(): number {
    return this.list.length;
  }

  init(): void {
    this.root.name = 'collapse-bridges';
    this.ctx.engine.scene.add(this.root);
    const geo = deckGeometry();
    const mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.88, metalness: 0 });
    mat.name = 'collapse-concrete';
    const mesh = new THREE.InstancedMesh(geo, mat, CAP);
    mesh.name = 'collapse-bridges';
    mesh.count = 0;
    mesh.frustumCulled = false;
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.visible = false;
    mesh.userData.warmup = true;
    mesh.userData.perfOwner = 'collapse';
    mesh.setColorAt(0, _c.set(0xffffff));
    this.root.add(mesh);
    this.mesh = mesh;
    for (let i = CAP - 1; i >= 0; i--) this.free.push(i);
    try {
      warmMaterials(this.ctx, [{ material: mat, instanced: 'color', shadow: true, geometry: geo }]);
    } catch {
      /* best effort */
    }
  }

  dispose(): void {
    for (const b of [...this.list]) this.remove(b);
    if (this.mesh) {
      this.mesh.geometry.dispose();
      (this.mesh.material as THREE.Material).dispose();
      this.mesh.dispose();
      this.mesh = null;
    }
    this.root.removeFromParent();
  }

  /**
   * A viaduct centred on LOCAL ground point `at`, running along the horizontal unit `axis`: `spans` spans of `span`
   * m, deck `h` m above the ground at the centre. `cars` parked fleet cars on the deck. Max 3 bridges (the oldest goes).
   */
  spawn(at: THREE.Vector3, axis: THREE.Vector3, spans = 5, span = 36, h = 16, cars = 4): Bridge | null {
    const mesh = this.mesh;
    if (!mesh) return null;
    spans = Math.max(2, Math.min(9, Math.round(spans)));
    span = Math.max(16, Math.min(80, span));
    while (this.list.length >= 3) this.remove(this.list[0]);
    const width = 11, th = 1.8;
    const ax = axis.x, az = axis.z;
    const al = len2(ax, az) || 1;
    const ux = ax / al, uz = az / al;
    const len = spans * span;
    const deckY = this.sys.groundAt(at.x, at.z) + h + th / 2;
    const points: THREE.Vector3[] = [];
    for (let k = 0; k <= spans; k++) {
      const s = -len / 2 + k * span;
      points.push(new THREE.Vector3(at.x + ux * s, deckY, at.z + uz * s));
    }
    const piers: number[] = [];
    for (let k = 1; k < spans; k++) piers.push(k);
    const br = { slots: new Int32Array(0), size: new Float32Array(0), nDeck: 0, nPier: 0, body: null, alive: true, pos: new THREE.Vector3() } as unknown as Bridge;
    const st = this.sys.registerInternalChain(
      {
        points, width, thickness: th, piers, material: 'concrete', massPerM: 26000, maxSeg: 18, name: 'bridge', riders: true,
        write: (i, m) => this.write(br, i, m),
      },
    );
    br.st = st;
    // pieces: deck (D) then piers (P) then 2 abutments (not drawn)
    const n = st.n;
    let nDeck = 0;
    for (let i = 0; i < n; i++) if (st.spec.segments[i].quat) nDeck = i + 1;
    br.nDeck = nDeck;
    br.nPier = Math.max(0, n - nDeck - 2);
    const drawn = nDeck + br.nPier;
    if (this.free.length < drawn) {
      st.unregister();
      return null;
    }
    br.slots = new Int32Array(n).fill(-1);
    br.size = new Float32Array(n * 3);
    let body: RAPIER.RigidBody | null = null;
    try {
      body = this.ctx.physics.world.createRigidBody(RAPIER.RigidBodyDesc.fixed());
    } catch (err) {
      reportError('[collapse] bridge body failed', err);
    }
    for (let i = 0; i < drawn; i++) {
      const slot = this.free.pop()!;
      br.slots[i] = slot;
      this.used = Math.max(this.used, slot + 1);
      br.size[i * 3] = st.hx[i] * 2;
      br.size[i * 3 + 1] = st.hy[i] * 2;
      br.size[i * 3 + 2] = st.hz[i] * 2;
      const deck = i < nDeck;
      mesh.setColorAt(slot, _c.setHex(deck ? 0xd8d2c6 : 0xbdb6aa));
      // the piece's own collider: deck = road (drivable), pier = building
      if (body) {
        try {
          const o = i * 4;
          const col = this.ctx.physics.world.createCollider(
            RAPIER.ColliderDesc.cuboid(st.hx[i], st.hy[i], st.hz[i])
              .setTranslation(st.rx[i], st.ry[i], st.rz[i])
              .setRotation({ x: st.rq[o], y: st.rq[o + 1], z: st.rq[o + 2], w: st.rq[o + 3] })
              .setFriction(deck ? 1 : 0.8)
              .setCollisionGroups(groups(G.WORLD, G.ALL)),
            body,
          );
          this.ctx.physics.tag(col, deck ? { kind: 'road', material: 'asphalt' } : { kind: 'building', material: 'concrete' });
          st.bindColliders(i, [col.handle]);
        } catch (err) {
          reportError('[collapse] bridge collider failed', err);
        }
      }
      this.write(br, i, restMatrix(st, i));
    }
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    br.body = body;
    br.handle = {
      get alive() {
        return br.alive;
      },
      get position() {
        return br.alive ? br.pos.set(at.x, deckY, at.z) : null;
      },
      despawn: () => this.remove(br),
    };
    this.list.push(br);
    mesh.count = this.used;
    mesh.visible = true;
    // traffic on the deck (parked: they ride the spans down)
    const fleet = this.ctx.fleet;
    if (fleet && cars > 0) {
      const yaw = Math.atan2(ux, uz);
      for (let c = 0; c < Math.min(8, cars); c++) {
        const s = -len / 2 + span * 0.5 + ((c + 0.5) / cars) * (len - span) + (c % 2 ? 4 : -4);
        const lat = c % 2 ? 2.6 : -2.6;
        _v.set(at.x + ux * s - uz * lat, deckY + th / 2 + 0.2, at.z + uz * s + ux * lat);
        try {
          fleet.spawn('random', { position: _v.clone(), yaw: c % 2 ? yaw : yaw + Math.PI }, { ai: 'parked' });
        } catch {
          /* fleet budget */
        }
      }
    }
    return br;
  }

  /** Segment frame from D03 → instance (× the piece's box size, root-relative). Abutments are not drawn. */
  private write(br: Bridge, i: number, m: THREE.Matrix4 | null): void {
    const mesh = this.mesh;
    if (!mesh || !br.alive || i < 0 || i >= br.slots.length) return;
    const slot = br.slots[i];
    if (slot < 0) return;
    if (!m) mesh.setMatrixAt(slot, ZERO);
    else {
      _s.makeScale(br.size[i * 3], br.size[i * 3 + 1], br.size[i * 3 + 2]);
      _m.multiplyMatrices(m, _s);
      const rp = this.root.position;
      _m.elements[12] -= rp.x;
      _m.elements[13] -= rp.y;
      _m.elements[14] -= rp.z;
      mesh.setMatrixAt(slot, _m);
    }
    this.dirty = true;
  }

  remove(br: Bridge): void {
    if (!br.alive) return;
    br.alive = false;
    try {
      br.st.unregister();
    } catch {
      /* gone */
    }
    if (br.body) this.ctx.physics.removeBody(br.body);
    br.body = null;
    const mesh = this.mesh;
    for (let i = 0; i < br.slots.length; i++) {
      if (br.slots[i] < 0) continue;
      mesh?.setMatrixAt(br.slots[i], ZERO);
      this.free.push(br.slots[i]);
    }
    this.dirty = true;
    const k = this.list.indexOf(br);
    if (k >= 0) this.list.splice(k, 1);
    if (!this.list.length && mesh) {
      mesh.count = 0;
      mesh.visible = false;
      this.used = 0;
      this.free.length = 0;
      for (let i = CAP - 1; i >= 0; i--) this.free.push(i);
    }
  }

  update(): void {
    const mesh = this.mesh;
    if (!mesh) return;
    const rp = this.root.position;
    if (Math.abs(rp.x) > 4000 || Math.abs(rp.z) > 4000) {
      const arr = mesh.instanceMatrix.array as Float32Array;
      for (let s = 0; s < this.used; s++) {
        if (arr[s * 16] === 0 && arr[s * 16 + 5] === 0) continue;
        arr[s * 16 + 12] += rp.x;
        arr[s * 16 + 13] += rp.y;
        arr[s * 16 + 14] += rp.z;
      }
      rp.set(0, 0, 0);
      this.dirty = true;
    }
    if (this.dirty) {
      this.dirty = false;
      mesh.count = this.used;
      mesh.instanceMatrix.needsUpdate = true;
    }
  }

  nearest(p: THREE.Vector3): Bridge | null {
    let best: Bridge | null = null, bd = Infinity;
    for (const b of this.list) {
      const d = len2(b.st.hc.x - p.x, b.st.hc.z - p.z);
      if (d < bd) {
        bd = d;
        best = b;
      }
    }
    return best;
  }
}

function restMatrix(st: Structure, i: number): THREE.Matrix4 {
  const o = i * 4;
  _q.set(st.rq[o], st.rq[o + 1], st.rq[o + 2], st.rq[o + 3]);
  return _m.compose(_v.set(st.rx[i], st.ry[i], st.rz[i]), _q, _sc.set(1, 1, 1));
}

/** Unit box with an asphalt top (vertex colours × instance colour). */
function deckGeometry(): THREE.BufferGeometry {
  const g = new THREE.BoxGeometry(1, 1, 1).toNonIndexed();
  g.deleteAttribute('uv');
  const nrm = g.getAttribute('normal') as THREE.BufferAttribute;
  const col = new Float32Array(nrm.count * 3);
  for (let i = 0; i < nrm.count; i++) {
    const top = nrm.getY(i) > 0.9;
    const c = top ? 0.36 : 1;
    col[i * 3] = c;
    col[i * 3 + 1] = c * (top ? 1.02 : 1);
    col[i * 3 + 2] = c * (top ? 1.08 : 1);
  }
  g.setAttribute('color', new THREE.BufferAttribute(col, 3));
  g.computeBoundingSphere();
  return g;
}
