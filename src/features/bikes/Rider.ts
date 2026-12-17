import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import type { CharacterHandle } from '../characters/types';
import type { Appearance } from '../../npc/appearance';
import { lookAppearance } from '../../npc/appearance';
import { EXT, PART, STYLE } from '../../npc/model';
import { Rng } from '../../core/rng';
import { RIDER_HIP, type BikeSpec } from './defs';

const DEG = Math.PI / 180;
const _t = new THREE.Matrix4();
const _r = new THREE.Matrix4();
const _v = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _s = new THREE.Vector3(1, 1, 1);

/**
 * V06 · The rider: one C01 pooled character in the seated pilot pose (hands forward on the bars), helmet + riding
 * jacket, placed on the seat every frame from the bike's drawn matrix (lean included), bent forward over the tank by
 * the bike's riding position (+ a crouch at speed, an arch in a wheelie). Hidden while a C03 ragdoll flies in his place.
 */
export class Rider {
  handle: CharacterHandle | null = null;
  readonly look: Appearance;
  /** The last world matrix written (LOCAL, no scale): the ragdoll starts from it. */
  readonly matrix = new THREE.Matrix4();
  private shown = true;

  constructor(private ctx: GameContext) {
    const a = lookAppearance('heroic', Rng.from(0x6b17e, 6));
    const bit = (b: number) => 2 ** b;
    a.flags &= ~(bit(PART.hairLong) | bit(PART.hairBun) | bit(PART.hairPony) | bit(PART.cap) | bit(PART.sunHat) | bit(PART.glasses) | bit(PART.bag) | bit(PART.backpack));
    a.flags |= bit(PART.jacket) | bit(STYLE.sleeves) | bit(STYLE.longSleeves) | bit(STYLE.trousers);
    a.top = 0x1d1f24;
    a.inner = 0xff7a6b;
    a.bottom = 0x2b3550;
    a.shoes = 0x1c1c22;
    a.acc = 0xf4f2ee;
    a.ext = (a.ext ?? 0) | bit(EXT.helmet);
    this.look = a;
  }

  /** Make the character (lazily: C01 may come up after us). */
  ensure(): CharacterHandle | null {
    if (this.handle && this.handle.alive) return this.handle;
    const ch = this.ctx.characters;
    if (!ch) return null;
    try {
      this.handle = ch.create({ look: this.look, seed: 0x6b17e, shadow: true, rubberneck: false, clip: 'sitPilot' });
      this.handle.visible = this.shown;
    } catch {
      this.handle = null;
    }
    return this.handle;
  }

  set visible(on: boolean) {
    this.shown = on;
    if (this.handle) this.handle.visible = on;
  }

  get visible(): boolean {
    return this.shown;
  }

  /**
   * Seat him on the bike: `bike` = position + drawn rotation (lean included), `crouch` 0..1 (tucked in at speed),
   * `arch` rad (sits back in a wheelie).
   */
  place(pos: THREE.Vector3, quat: THREE.Quaternion, spec: BikeSpec, crouch: number, arch: number): void {
    // bike frame → seat → forward lean about the hip → feet origin below the hip
    this.matrix.compose(pos, quat, _s);
    _t.makeTranslation(0, spec.seatY + 0.08, spec.seatZ + 0.04);
    this.matrix.multiply(_t);
    const lean = (spec.lean + crouch * 12) * DEG - arch;
    _r.makeRotationX(lean);
    this.matrix.multiply(_r);
    _t.makeTranslation(0, -RIDER_HIP, 0);
    this.matrix.multiply(_t);
    const h = this.ensure();
    if (h) h.setMatrix(this.matrix);
  }

  /** Feet origin + yaw of the current pose (for fallbacks). */
  origin(out: THREE.Vector3): THREE.Vector3 {
    this.matrix.decompose(out, _q, _v);
    return out;
  }

  dispose(): void {
    this.handle?.dispose();
    this.handle = null;
  }
}
