import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type { GameContext } from '../../game/contracts';
import { libMaterial } from '../../core/materials';

/**
 * FR-0004 · what he climbs: a yellow boarding ladder hooked on a jet's sill, or airstairs up to an airliner's door (with
 * the door frame and its leaf). Built to height on demand (one merged mesh each + the leaf), left standing after he has
 * gone in: the ladder tips over when the jet moves off, both fold away after a while. The group's frame: +Z out of the
 * plane's side, origin on the ground under the sill; core shifts it with the origin (top-level scene child).
 */
const _c = new THREE.Color();
const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3(1, 1, 1);

function box(out: THREE.BufferGeometry[], w: number, h: number, d: number, x: number, y: number, z: number, color: number, rx = 0): void {
  const g = new THREE.BoxGeometry(w, h, d).toNonIndexed();
  g.applyMatrix4(_m.compose(_p.set(x, y, z), _q.setFromEuler(_e.set(rx, 0, 0)), _s));
  const n = g.getAttribute('position').count, a = new Float32Array(n * 3);
  _c.set(color);
  for (let i = 0; i < n; i++) _c.toArray(a, i * 3);
  g.setAttribute('color', new THREE.BufferAttribute(a, 3));
  out.push(g);
}

/** Horizontal run of the airstairs per metre of height. */
export const STAIR_RUN = 1.15;

export class ClimbProp {
  readonly root = new THREE.Group();
  private readonly geos: THREE.BufferGeometry[] = [];
  private readonly body: THREE.Mesh;
  private leaf: THREE.Mesh | null = null;
  private age = 0;
  private left = false;
  private tip = -1;
  gone = false;

  /** height = ground → sill / cabin floor (m). */
  constructor(private readonly ctx: GameContext, readonly kind: 'ladder' | 'stairs', readonly height: number) {
    const g: THREE.BufferGeometry[] = [];
    const H = height;
    if (kind === 'ladder') {
      const YEL = 0xf2c230;
      for (const x of [0.24, -0.24]) {
        box(g, 0.05, H + 0.35, 0.05, x, (H + 0.35) / 2, 0.12, YEL);
        box(g, 0.05, 0.05, 0.32, x, H + 0.33, -0.03, YEL); // the hooks over the sill
        box(g, 0.05, 0.05, 0.16, x, 0.9, 0.05, 0x2b2e33); // stand-offs
      }
      for (let y = 0.3; y < H + 0.2; y += 0.3) box(g, 0.44, 0.035, 0.05, 0, y, 0.12, 0xd9d9d4);
    } else {
      const n = Math.max(2, Math.round(H / 0.2)), run = H * STAIR_RUN, W = 1.1;
      const dy = H / n, dz = run / n, len = Math.sqrt(run * run + H * H), a = Math.atan2(H, run);
      box(g, W + 0.1, 0.1, 0.9, 0, H - 0.06, 0.45, 0xc9ccd2); // the landing at the door
      for (let i = 1; i < n; i++) box(g, W, 0.05, dz * 0.92, 0, H - i * dy, 0.9 + (i - 0.5) * dz, 0xb9bdc6);
      for (const x of [W / 2 + 0.05, -W / 2 - 0.05]) {
        box(g, 0.07, 0.3, len, x, H / 2 - 0.12, 0.9 + run / 2, 0xf4f1ea, a);
        box(g, 0.045, 0.045, len, x, H / 2 + 0.92, 0.9 + run / 2, 0xff7a6b, a);
        box(g, 0.045, 0.045, 0.9, x, H + 0.92, 0.45, 0xff7a6b);
        for (let i = 0; i <= 4; i++) box(g, 0.04, 0.95, 0.04, x, H * (1 - i / 4) + 0.45, 0.9 + (run * i) / 4, 0x8a9098);
      }
      if (H > 1.4) {
        // the truck frame under the high end
        for (const x of [0.5, -0.5]) box(g, 0.1, H - 0.1, 0.1, x, (H - 0.1) / 2, 0.75, 0x5a5f68);
        box(g, 1.7, 0.35, 1.5, 0, 0.5, 1, 0x3f4650);
        for (const x of [0.8, -0.8]) for (const z of [0.5, 1.5]) box(g, 0.2, 0.5, 0.5, x, 0.25, z, 0x1c1d20);
      }
      // the doorway: a dark opening in a pale frame (the fuselage itself has no hole)
      box(g, 0.86, 1.9, 0.1, 0, H + 0.95, -0.02, 0x101216);
      box(g, 1.06, 0.1, 0.18, 0, H + 1.94, 0, 0xe9e6de);
      for (const x of [0.48, -0.48]) box(g, 0.1, 1.98, 0.18, x, H + 0.97, 0, 0xe9e6de);
      const lg: THREE.BufferGeometry[] = [];
      box(lg, 0.9, 1.92, 0.08, 0.45, 0, 0, 0xf4f1ea);
      box(lg, 0.2, 0.26, 0.09, 0.45, 0.42, 0, 0x2a3a4a);
      box(lg, 0.16, 0.05, 0.12, 0.74, -0.05, 0, 0xd94f3f);
      this.leaf = this.mesh(lg);
      this.leaf.position.set(-0.45, H + 0.96, 0.1);
      this.root.add(this.leaf);
    }
    this.body = this.mesh(g);
    this.root.add(this.body);
    this.root.name = `boarding-${kind}`;
    this.root.userData.owner = 'boarding';
  }

  private mesh(parts: THREE.BufferGeometry[]): THREE.Mesh {
    const g = mergeGeometries(parts)!;
    for (const p of parts) p.dispose();
    this.geos.push(g);
    const m = new THREE.Mesh(g, libMaterial('vc.flat', this.ctx));
    m.castShadow = true;
    m.receiveShadow = true;
    return m;
  }

  /** The airliner door, 0 shut … 1 swung open against the fuselage. */
  door(k: number): void {
    if (this.leaf) this.leaf.rotation.y = -2.6 * k;
  }

  /** The ladder slides down from the sill (k 0..1). */
  unfold(k: number): void {
    const s = Math.max(0.05, k);
    this.body.scale.y = s;
    this.body.position.y = (this.height + 0.35) * (1 - s);
  }

  /** He is in: it stays for a while. */
  leave(): void {
    this.left = true;
    this.age = 0;
  }

  /** `moved` = how far what it leaned on has gone (m). */
  update(dt: number, moved: number): void {
    if (this.gone || !this.left) return;
    this.age += dt;
    if (this.kind === 'ladder' && this.tip < 0 && moved > 0.35) this.tip = 0;
    if (this.tip >= 0 && this.tip < 1) {
      this.tip = Math.min(1, this.tip + dt / 0.9);
      this.body.rotation.x = 1.52 * this.tip * this.tip; // falls away from the plane, about its feet
      this.body.position.y = 0.06 * this.tip;
      if (this.tip >= 1) this.ctx.fx.dust(this.root.position, 0.4);
    }
    if (this.age > 25) this.dispose();
  }

  dispose(): void {
    if (this.gone) return;
    this.gone = true;
    this.root.removeFromParent();
    for (const g of this.geos) g.dispose();
  }
}
