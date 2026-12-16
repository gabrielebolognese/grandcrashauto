import * as THREE from 'three';
import type RAPIER from '@dimforge/rapier3d-compat';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { G, groups, RAPIER as R } from '../../../core/Physics';
import { GLOBAL_UNIFORMS } from '../../../core/uniforms';
import { warmMaterials } from '../../../core/warm';
import type { GameContext } from '../../../game/contracts';
import { KIT } from '../config';
import type { Kit, Prefab, PrefabPart } from '../Kit';
import { painted } from './Cannon';

type PadKind = 'boost' | 'tramp';

interface Pad {
  pf: Prefab;
  kind: PadKind;
  root: THREE.Group;
  deck: THREE.Mesh;
  top: THREE.Mesh;
  geos: THREE.BufferGeometry[];
  body: RAPIER.RigidBody | null;
  shape: RAPIER.Cuboid;
  /** Sensor box centre (LOCAL) + rotation, rebuilt by place(). */
  centre: THREE.Vector3;
  rot: { x: number; y: number; z: number; w: number };
  up: THREE.Vector3;
  fwd: THREE.Vector3;
  /** World size (m) of the pad (trampoline side / boost length). */
  size: number;
  deckY: number;
  frozen: boolean;
  alive: boolean;
  fires: number;
  best: number;
  /** Visual mat dip (trampoline) / flash (boost), 0..1. */
  kick: number;
  /** body handle → clock time it may fire again. */
  cool: Map<number, number>;
  /** Trampoline collider hull (pad frame); null = flat (boost pad). */
  hull: Float32Array | null;
}

const _m = new THREE.Matrix4();
const _corner = new THREE.Vector3();
const _cam = new THREE.Vector3();
const _rv = { x: 0, y: 0, z: 0 } as RAPIER.Vector;
const _ra = { x: 0, y: 0, z: 0 } as RAPIER.Vector;
const _hit = new THREE.Vector3();

/**
 * G08 · `kit.boostpad` and `kit.trampoline`. Both are a fixed deck (trampoline: a drive-on frustum with a sprung mat;
 * boost pad: a 12 cm slab with chasing neon chevrons) plus a sensor box queried every fixed step
 * (`intersectionsWithShape`): any dynamic body inside (the player's car, NPC / fleet cars, a plane, kit pieces, wreck
 * pieces) gets its velocity changed once per cooldown. Boost pad: speed along its arrows = max(along + strength / 2,
 * strength). Trampoline: v_n' = max(−v_n × bounce, kick × bounce × √(size / 12) capped ×3), so a car driving on flies
 * ~22 m up and keeps bouncing; a plane (tagged 'plane') gets the same on its whole body. Big bounces (≥ 40 m/s) dip
 * time to 35 % for a beat.
 */
export class Pads {
  private pads: Pad[] = [];
  private clock = 0;
  private cur: Pad | null = null;
  private chevMat: THREE.MeshBasicMaterial | null = null;
  private matMat: THREE.MeshStandardMaterial | null = null;
  private slowT = 0;
  private prune = 0;
  private readonly onHit = (c: RAPIER.Collider): boolean => {
    const pad = this.cur;
    if (!pad) return false;
    const b = c.parent();
    if (!b || !b.isDynamic()) return true;
    const until = pad.cool.get(b.handle);
    if (until !== undefined && until > this.clock) return true;
    if (pad.kind === 'boost') this.boost(pad, b);
    else this.bounce(pad, b, c);
    return true;
  };

  constructor(private readonly kit: Kit) {}

  private get ctx(): GameContext {
    return this.kit.ctx;
  }

  init(): void {
    const chev = new THREE.MeshBasicMaterial({ vertexColors: true, toneMapped: false, transparent: true, depthWrite: false, side: THREE.DoubleSide });
    chev.name = 'kit.chevron';
    chev.onBeforeCompile = (sh) => {
      sh.uniforms.uTime = GLOBAL_UNIFORMS.uTime;
      sh.vertexShader = sh.vertexShader
        .replace('#include <common>', '#include <common>\nattribute float aPhase;\nuniform float uTime;\nvarying float vGlow;')
        .replace('#include <begin_vertex>', '#include <begin_vertex>\nfloat ph = fract(uTime * 1.7 - aPhase);\nvGlow = 0.25 + 1.75 * pow(1.0 - ph, 3.0);');
      sh.fragmentShader = sh.fragmentShader
        .replace('#include <common>', '#include <common>\nvarying float vGlow;')
        .replace('#include <color_fragment>', '#include <color_fragment>\ndiffuseColor.rgb *= vGlow;\ndiffuseColor.a *= clamp(0.45 + vGlow * 0.4, 0.0, 1.0);');
    };
    chev.customProgramCacheKey = () => 'kit.chevron.v1';
    this.chevMat = chev;
    const mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.85, metalness: 0.0, side: THREE.DoubleSide });
    mat.name = 'kit.trampMat';
    this.matMat = mat;
    warmMaterials(this.ctx, [{ material: chev, geometry: chevronGeometry(1, 1) }, { material: mat, shadow: true }]);
  }

  make(pf: Prefab, kind: PadKind): PrefabPart | null {
    const { ctx } = this;
    if (!this.chevMat || !this.matMat) return null;
    const s = Math.max(0.1, Math.min(10, pf.scale));
    const geos: THREE.BufferGeometry[] = [];
    let deckGeo: THREE.BufferGeometry;
    let topGeo: THREE.BufferGeometry;
    let size: number;
    let deckY: number;
    let hull: Float32Array | null = null;
    if (kind === 'tramp') {
      size = Math.max(3, ((pf.params.size as number) ?? 12) * s);
      deckY = 0.45 + size * 0.008;
      const skirt = deckY * 3.2;
      const g = trampolineGeometry(size, deckY, skirt);
      deckGeo = g.deck;
      topGeo = g.top;
      const a = size / 2;
      const b = a + skirt;
      hull = new Float32Array([-b, 0, -b, b, 0, -b, b, 0, b, -b, 0, b, -a, deckY, -a, a, deckY, -a, a, deckY, a, -a, deckY, a]);
    } else {
      size = KIT.boost.length * s;
      const w = KIT.boost.width * s;
      deckY = 0.1 * Math.min(2, s);
      deckGeo = boostDeckGeometry(size, w, deckY);
      topGeo = chevronGeometry(size, w);
      topGeo.translate(0, deckY + 0.03, 0);
    }
    geos.push(deckGeo, topGeo);
    const root = new THREE.Group();
    root.name = `kit.${kind === 'tramp' ? 'trampoline' : 'boostpad'}`;
    root.userData.owner = 'contraptions';
    const deck = new THREE.Mesh(deckGeo, this.kit.looks.staticMat);
    deck.castShadow = kind === 'tramp' && !!ctx.quality.current.shadows;
    deck.receiveShadow = true;
    const top = new THREE.Mesh(topGeo, kind === 'tramp' ? this.matMat : this.chevMat);
    top.receiveShadow = kind === 'tramp';
    top.renderOrder = kind === 'boost' ? 2 : 0;
    root.add(deck, top);
    ctx.engine.scene.add(root);
    const sensH = kind === 'tramp' ? Math.max(3, size * 0.12) : 1.6;
    const half = kind === 'tramp' ? size / 2 + 0.5 : size / 2;
    const halfX = kind === 'tramp' ? half : (KIT.boost.width * s) / 2;
    const pad: Pad = {
      pf, kind, root, deck, top, geos, body: null, shape: new R.Cuboid(halfX, sensH, half), centre: new THREE.Vector3(), rot: { x: 0, y: 0, z: 0, w: 1 },
      up: new THREE.Vector3(0, 1, 0), fwd: new THREE.Vector3(0, 0, 1), size, deckY, frozen: pf.frozen, alive: true, fires: 0, best: 0, kick: 0, cool: new Map(), hull,
    };
    this.place(pad);
    this.pads.push(pad);
    return {
      alive: () => pad.alive,
      setFrozen: (on: boolean) => {
        pad.frozen = on;
        pad.cool.clear();
      },
      setPose: (p: THREE.Vector3, q: THREE.Quaternion) => {
        pad.pf.p.copy(p);
        pad.pf.q.copy(q);
        this.place(pad);
      },
      bounds: (toFrame: THREE.Matrix4, out: THREE.Box3) => this.bounds(pad, toFrame, out),
      position: (out: THREE.Vector3) => out.copy(pad.root.position),
      fixedUpdate: () => this.sense(pad),
      update: (_dt: number, real: number) => this.animate(pad, real),
      shift: (d: THREE.Vector3) => {
        pad.centre.x -= d.x;
        pad.centre.z -= d.z;
      },
      remove: () => this.remove(pad),
      stats: (): Record<string, number> =>
        pad.kind === 'tramp'
          ? { bounces: pad.fires, best: Math.round(pad.best), size: Math.round(pad.size) }
          : { boosts: pad.fires, strength: Math.round((pad.pf.params.strength as number) ?? 55) },
    };
  }

  /** Root, fixed deck body and sensor box at the prefab's pose. */
  private place(pad: Pad): void {
    const { ctx } = this;
    const p = pad.pf.p;
    const q = pad.pf.q;
    pad.root.position.copy(p);
    pad.root.quaternion.copy(q);
    pad.root.updateMatrixWorld(true);
    pad.up.set(0, 1, 0).applyQuaternion(q);
    pad.fwd.set(0, 0, 1).applyQuaternion(q);
    const sh = pad.shape.halfExtents.y;
    pad.centre.copy(pad.up).multiplyScalar(pad.deckY + sh - 0.4).add(p);
    pad.rot.x = q.x;
    pad.rot.y = q.y;
    pad.rot.z = q.z;
    pad.rot.w = q.w;
    if (pad.body) ctx.physics.removeBody(pad.body);
    pad.body = null;
    const hull = pad.hull;
    if (!hull) return; // the boost pad is flat: wheels roll over it
    try {
      const body = ctx.physics.world.createRigidBody(R.RigidBodyDesc.fixed().setTranslation(p.x, p.y, p.z).setRotation({ x: q.x, y: q.y, z: q.z, w: q.w }));
      const d = R.ColliderDesc.convexHull(hull);
      if (d) {
        d.setFriction(0.9).setRestitution(0.2).setCollisionGroups(groups(G.WORLD, G.ALL));
        const c = ctx.physics.world.createCollider(d, body);
        ctx.physics.tag(c, { kind: 'staticProp', material: 'plastic', data: 'kit.trampoline' });
      }
      pad.body = body;
    } catch {
      /* physics not ready */
    }
  }

  /** Kit sub, once per fixed step (before the parts). */
  tick(dt: number): void {
    this.clock += dt;
  }

  private sense(pad: Pad): void {
    if (!pad.alive || pad.frozen) return;
    this.cur = pad;
    try {
      this.ctx.physics.world.intersectionsWithShape(pad.centre, pad.rot, pad.shape, this.onHit, undefined, groups(G.ALL, G.ALL & ~G.WORLD));
    } catch {
      /* world mid-rebuild */
    }
    this.cur = null;
    if (++this.prune > 240 && pad.cool.size) {
      this.prune = 0;
      for (const [h, t] of pad.cool) if (t < this.clock) pad.cool.delete(h);
    }
  }

  private boost(pad: Pad, b: RAPIER.RigidBody): void {
    const strength = Math.max(5, ((pad.pf.params.strength as number) ?? 55) * Math.sqrt(Math.max(0.3, Math.min(4, pad.pf.scale))));
    const v = b.linvel(_rv);
    const f = pad.fwd;
    const along = v.x * f.x + v.y * f.y + v.z * f.z;
    if (along > strength * 1.5) return; // already flying past it
    const next = Math.max(along + strength * 0.5, strength);
    const d = next - along;
    b.setLinvel({ x: v.x + f.x * d, y: v.y + f.y * d, z: v.z + f.z * d }, true);
    pad.cool.set(b.handle, this.clock + KIT.boost.cooldown);
    pad.fires++;
    pad.kick = 1;
    const t = b.translation(_ra);
    _hit.set(t.x, t.y, t.z);
    this.kit.sound.whoosh(_hit, Math.min(1, 0.4 + strength / 120));
    if (b.handle === this.ctx.vehicle.chassis?.handle) this.ctx.cameraRig.shake(0.18, 0.3);
    this.ctx.events.emit('contraptions.boost', { position: pad.root.position, speed: next });
  }

  private bounce(pad: Pad, b: RAPIER.RigidBody, c: RAPIER.Collider): void {
    const { ctx } = this;
    const v = b.linvel(_rv);
    const n = pad.up;
    const vn = v.x * n.x + v.y * n.y + v.z * n.z;
    if (vn > 6) return; // already on its way up
    const T = KIT.trampoline;
    const bounce = Math.max(0.3, Math.min(2, (pad.pf.params.bounce as number) ?? 1));
    const plane = ctx.physics.tagOf(c.handle)?.kind === 'plane';
    const sizeK = Math.min(3, Math.sqrt(pad.size / T.refSize));
    const kick = T.kick * bounce * sizeK * (plane ? T.planeKickK : 1);
    const next = Math.max(-vn * bounce, kick);
    const d = next - vn;
    b.setLinvel({ x: v.x + n.x * d, y: v.y + n.y * d, z: v.z + n.z * d }, true);
    // calm the tumble a little so a car lands on its wheels more often than not
    const w = b.angvel(_ra);
    b.setAngvel({ x: w.x * 0.5, y: w.y, z: w.z * 0.5 }, true);
    pad.cool.set(b.handle, this.clock + T.cooldown);
    pad.fires++;
    pad.best = Math.max(pad.best, next);
    pad.kick = Math.min(1, 0.4 + next / 40);
    const t = b.translation(_ra);
    _hit.set(t.x, pad.root.position.y + pad.deckY, t.z);
    this.kit.sound.boing(_hit, pad.size, Math.min(1, b.mass() / 4000));
    ctx.events.emit('contraptions.bounce', { position: _hit, speed: next, size: pad.size, plane, body: b.handle });
    const player = b.handle === ctx.vehicle.chassis?.handle || plane;
    if (player || next > T.slowmoMinSpeed) {
      ctx.engine.camera.getWorldPosition(_cam);
      const dist = _cam.distanceTo(_hit);
      if (dist < 150) ctx.cameraRig.shake(Math.min(0.5, 0.15 + next / 120) * (1 - dist / 150), 0.4);
      if (next > T.slowmoMinSpeed && this.slowT <= 0) {
        this.slowT = 1.1;
        ctx.game.holdTimeScale('contraptions.tramp', 0.35);
      }
      if (plane || next > T.slowmoMinSpeed) {
        try {
          ctx.fx.dust(_hit, Math.min(4, 1 + pad.size / 30), '#e9dcc4');
        } catch {
          /* fx */
        }
      }
    }
  }

  private animate(pad: Pad, real: number): void {
    if (pad.kick > 0) {
      pad.kick = Math.max(0, pad.kick - real * (pad.kind === 'tramp' ? 2.6 : 3));
      if (pad.kind === 'tramp') {
        // the mat sags then springs back (damped wobble)
        const k = pad.kick;
        pad.top.position.y = -pad.deckY * 0.8 * k * Math.cos((1 - k) * 14);
      } else {
        const s = 1 + 0.25 * pad.kick;
        pad.top.scale.set(s, 1, 1);
      }
    } else if (pad.top.position.y !== 0 || pad.top.scale.x !== 1) {
      pad.top.position.y = 0;
      pad.top.scale.set(1, 1, 1);
    }
  }

  /** Runs once per frame (Kit sub): the slow-mo hold. */
  update(real: number): void {
    if (this.slowT > 0) {
      this.slowT -= real;
      if (this.slowT <= 0) this.ctx.game.holdTimeScale('contraptions.tramp', null);
    }
  }

  private bounds(pad: Pad, toFrame: THREE.Matrix4, out: THREE.Box3): void {
    pad.root.updateMatrixWorld(true);
    const bb = pad.deck.geometry.boundingBox;
    if (!bb) return;
    _m.multiplyMatrices(toFrame, pad.deck.matrixWorld);
    for (let i = 0; i < 8; i++) out.expandByPoint(_corner.set(i & 1 ? bb.max.x : bb.min.x, i & 2 ? bb.max.y + 0.5 : bb.min.y, i & 4 ? bb.max.z : bb.min.z).applyMatrix4(_m));
  }

  private remove(pad: Pad): void {
    if (!pad.alive) return;
    pad.alive = false;
    if (pad.body) this.ctx.physics.removeBody(pad.body);
    pad.body = null;
    pad.root.removeFromParent();
    for (const g of pad.geos) g.dispose();
    pad.geos.length = 0;
    pad.cool.clear();
    const i = this.pads.indexOf(pad);
    if (i >= 0) this.pads.splice(i, 1);
    if (!this.pads.length && this.slowT > 0) {
      this.slowT = 0;
      this.ctx.game.holdTimeScale('contraptions.tramp', null);
    }
  }

  dispose(): void {
    for (const p of [...this.pads]) this.remove(p);
    // materials stay (their programs were warmed); nothing else is shared
  }
}

// ─────────────────────────────── geometry ───────────────────────────────

/** A square frustum (CylinderGeometry with 4 sides turned 45°): half side at the bottom b, top a, height h. */
function frustum(a: number, b: number, h: number, hex: number, y0 = 0): THREE.BufferGeometry {
  const g = new THREE.CylinderGeometry(a * Math.SQRT2, b * Math.SQRT2, h, 4, 1, false);
  g.rotateY(Math.PI / 4);
  g.translate(0, y0 + h / 2, 0);
  return painted(g, hex);
}

/** Trampoline: the drive-on skirt + rim (deck, vertex coloured) and the mat with its target rings (top). */
function trampolineGeometry(size: number, deckY: number, skirt: number): { deck: THREE.BufferGeometry; top: THREE.BufferGeometry } {
  const a = size / 2;
  const parts: THREE.BufferGeometry[] = [frustum(a, a + skirt, deckY, 0x5cc8d6)];
  // padded rim: four coral bumpers around the mat
  const rimW = Math.max(0.3, size * 0.045);
  const rimH = Math.max(0.12, deckY * 0.25);
  for (let i = 0; i < 4; i++) {
    const bar = new THREE.BoxGeometry(size + rimW, rimH, rimW);
    bar.translate(0, deckY + rimH / 2 - 0.02, a - rimW / 2);
    bar.rotateY((i * Math.PI) / 2);
    parts.push(painted(bar, i % 2 ? 0xff7a6b : 0xffb38a));
  }
  // springs: little yellow blocks along the rim, inside it
  const n = Math.max(4, Math.min(16, Math.round(size / 2)));
  for (let i = 0; i < 4; i++)
    for (let k = 0; k < n; k++) {
      const sp = new THREE.BoxGeometry(rimW * 0.35, rimH * 0.7, rimW * 1.1);
      sp.translate(-a + rimW + ((k + 0.5) / n) * (size - 2 * rimW), deckY + rimH * 0.35, a - rimW * 1.3);
      sp.rotateY((i * Math.PI) / 2);
      parts.push(painted(sp, 0xffd23a));
    }
  const deck = mergeGeometries(parts, false)!;
  for (const p of parts) p.dispose();
  deck.computeVertexNormals();
  deck.computeBoundingBox();
  deck.computeBoundingSphere();
  // mat: dark fabric + a butter target ring + a coral bullseye
  const mp: THREE.BufferGeometry[] = [];
  const m = new THREE.PlaneGeometry(size - rimW * 2.2, size - rimW * 2.2);
  m.rotateX(-Math.PI / 2);
  m.translate(0, deckY + 0.02, 0);
  mp.push(painted(m, 0x2c2f3a));
  const r1 = new THREE.RingGeometry(a * 0.48, a * 0.6, 40);
  r1.rotateX(-Math.PI / 2);
  r1.translate(0, deckY + 0.04, 0);
  mp.push(painted(r1, 0xffe39a));
  const r0 = new THREE.CircleGeometry(a * 0.16, 28);
  r0.rotateX(-Math.PI / 2);
  r0.translate(0, deckY + 0.04, 0);
  mp.push(painted(r0, 0xff7a6b));
  const top = mergeGeometries(mp, false)!;
  for (const p of mp) p.dispose();
  top.computeVertexNormals();
  top.computeBoundingBox();
  top.computeBoundingSphere();
  return { deck, top };
}

/** Boost pad slab: asphalt-dark plate with aqua edge strips. */
function boostDeckGeometry(len: number, w: number, h: number): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const plate = new THREE.BoxGeometry(w, h, len);
  plate.translate(0, h / 2, 0);
  parts.push(painted(plate, 0x2a2d38));
  for (const sx of [-1, 1]) {
    const strip = new THREE.BoxGeometry(w * 0.06, h * 1.15, len);
    strip.translate(sx * w * 0.47, (h * 1.15) / 2, 0);
    parts.push(painted(strip, 0x5cc8d6));
  }
  const g = mergeGeometries(parts, false)!;
  for (const p of parts) p.dispose();
  g.computeVertexNormals();
  g.computeBoundingBox();
  g.computeBoundingSphere();
  return g;
}

/** Four flat chevrons pointing +Z; aPhase = their order so the glow chases forward. */
function chevronGeometry(len: number, w: number): THREE.BufferGeometry {
  const pos: number[] = [];
  const col: number[] = [];
  const ph: number[] = [];
  const c = new THREE.Color(0x7ff6ff).multiplyScalar(1.6);
  const N = 4;
  const step = len / N;
  const hw = w * 0.38;
  const th = step * 0.32;
  for (let i = 0; i < N; i++) {
    const z0 = -len / 2 + step * (i + 0.15);
    const tip = z0 + step * 0.55;
    // two quads: left arm and right arm of the chevron
    for (const x0 of [-hw, hw]) {
      const a = [x0, 0, z0];
      const b = [x0, 0, z0 + th];
      const d = [0, 0, tip];
      const e = [0, 0, tip + th];
      for (const v of [a, d, e, a, e, b]) {
        pos.push(v[0], v[1], v[2]);
        col.push(c.r, c.g, c.b);
        ph.push(i / N);
      }
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  g.setAttribute('aPhase', new THREE.Float32BufferAttribute(ph, 1));
  g.computeVertexNormals();
  g.computeBoundingBox();
  g.computeBoundingSphere();
  return g;
}
