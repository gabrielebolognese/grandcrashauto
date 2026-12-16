import * as THREE from 'three';
import { reportError } from '../../core/debugOverlay';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import { KI_HAIR_BIT, makeNpcAuraMaterial, makeNpcAuraUniforms, type NpcAuraUniforms, type NpcUniforms } from '../../npc/material';
import type { CharacterHandle, CharacterShell } from '../characters/types';
import { HF } from './config';

const _d = new THREE.Vector3();

/**
 * H04 · the aura shell + ki hair: the hero's pooled character drawn a second time with the additive flame material
 * (CharacterPool shell: +1 draw call while visible), and his hair floating with glowing tips (KI_HAIR_BIT + the shared
 * uNpcAura uniform). Colour and strength are uniforms: switching forms never recompiles a program.
 */
export class AuraShell {
  private shell: CharacterShell | null = null;
  private material: THREE.ShaderMaterial | null = null;
  private readonly u: NpcAuraUniforms = makeNpcAuraUniforms();
  private npcU: NpcUniforms | null = null;
  private handle: CharacterHandle | null = null;
  private time = 0;
  /** Current displayed colour (linear), eased toward the target. */
  private readonly col = new THREE.Color(1, 0.85, 0.4);
  private readonly want = new THREE.Color(1, 0.85, 0.4);
  private hairOn = false;

  constructor(private ctx: GameContext) {}

  init(): void {
    const chars = this.ctx.characters;
    if (!chars?.shell || !chars.uniforms) return;
    try {
      this.npcU = chars.uniforms;
      this.material = makeNpcAuraMaterial(this.npcU, this.u);
      this.shell = chars.shell(this.material);
      warmMaterials(this.ctx, [{ material: this.material, instanced: true, geometry: this.shell.mesh.geometry }]);
    } catch (err) {
      reportError('[heroForms] aura shell failed', err);
      this.shell = null;
    }
  }

  /** Set the target colour (sRGB hex) and glow multiplier. */
  color(hex: number, glow: number): void {
    this.want.setHex(hex).multiplyScalar(glow);
  }

  /**
   * Per frame. handle = the hero's body (null = hidden), strength 0..1.6, hair 0..1.5, vel = his velocity (the flames
   * stream behind him at speed). realDt drives the flicker.
   */
  update(realDt: number, handle: CharacterHandle | null, strength: number, hair: number, vel: THREE.Vector3): void {
    this.time += realDt;
    const k = 1 - Math.exp(-realDt * 6);
    this.col.lerp(this.want, k);
    const u = this.u;
    const on = !!handle && handle.alive && strength > 0.01;
    if (this.shell) this.shell.target = on ? handle : null;
    u.uAura.value.set(this.col.r, this.col.g, this.col.b, on ? strength : 0);
    u.uAuraT.value.set(this.time, HF.flameSpeed * (1 + 0.25 * Math.min(2, strength)), HF.pushMin, HF.pushMax);
    // the flames lick up when hovering, stream back along the flight at speed
    const sp = vel.length();
    _d.set(0, 1, 0);
    if (sp > 2) _d.addScaledVector(vel, -Math.min(3, sp / 40) / sp);
    u.uAuraDir.value.copy(_d.normalize());
    // ki hair: the flag bit on his body + the shared aura colour
    const hairOn = !!handle && handle.alive && hair > 0.01;
    if (handle?.setFlagBits && (hairOn !== this.hairOn || this.handle !== handle)) {
      if (this.handle && this.handle !== handle && this.handle.alive) this.handle.setFlagBits?.(0);
      handle.setFlagBits(hairOn ? KI_HAIR_BIT : 0);
    }
    this.hairOn = hairOn;
    this.handle = handle;
    if (this.npcU) this.npcU.uNpcAura.value.set(this.col.r, this.col.g, this.col.b, hairOn ? hair : 0);
  }

  get drawn(): boolean {
    return !!this.shell?.drawn;
  }

  dispose(): void {
    if (this.handle?.alive) this.handle.setFlagBits?.(0);
    this.handle = null;
    if (this.npcU) this.npcU.uNpcAura.value.w = 0;
    this.shell?.dispose();
    this.shell = null;
    this.material?.dispose();
    this.material = null;
  }
}
