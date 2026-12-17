import * as THREE from 'three';
import { reportError } from '../../core/debugOverlay';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import { makeNpcAuraMaterial, makeNpcAuraUniforms, type NpcAuraUniforms } from '../../npc/material';
import type { CharacterHandle, CharacterShell } from '../characters/types';
import { HF } from '../hero-forms/config';

const _d = new THREE.Vector3();

/**
 * H09 · Vantor's aura: his pooled character drawn a second time with H04's additive flame material (its own material +
 * uniforms: crimson, near-black in Eclipse). +1 draw call while shown. No ki hair (that uniform is the hero's).
 */
export class RivalAura {
  private shell: CharacterShell | null = null;
  private material: THREE.ShaderMaterial | null = null;
  private readonly u: NpcAuraUniforms = makeNpcAuraUniforms();
  private time = 0;
  private readonly col = new THREE.Color(0.9, 0.05, 0.08);
  private readonly want = new THREE.Color(0.9, 0.05, 0.08);

  constructor(private ctx: GameContext) {}

  init(): void {
    const chars = this.ctx.characters;
    if (!chars?.shell || !chars.uniforms || this.shell) return;
    try {
      this.material = makeNpcAuraMaterial(chars.uniforms, this.u);
      this.material.name = 'rival-aura';
      this.shell = chars.shell(this.material);
      this.shell.mesh.userData.owner = 'rival';
      warmMaterials(this.ctx, [{ material: this.material, instanced: true, geometry: this.shell.mesh.geometry }]);
    } catch (err) {
      reportError('[rival] aura shell failed', err);
      this.shell = null;
    }
  }

  /** Target colour (linear rgb) and glow multiplier. */
  color(r: number, g: number, b: number, glow: number): void {
    this.want.setRGB(r * glow, g * glow, b * glow);
  }

  update(realDt: number, handle: CharacterHandle | null, strength: number, vel: THREE.Vector3): void {
    this.time += realDt;
    this.col.lerp(this.want, 1 - Math.exp(-realDt * 5));
    const on = !!handle && handle.alive && strength > 0.01;
    if (this.shell) this.shell.target = on ? handle : null;
    const u = this.u;
    u.uAura.value.set(this.col.r, this.col.g, this.col.b, on ? strength : 0);
    u.uAuraT.value.set(this.time, HF.flameSpeed * (1.15 + 0.3 * Math.min(2, strength)), HF.pushMin, HF.pushMax * 1.1);
    const sp = vel.length();
    _d.set(0, 1, 0);
    if (sp > 2) _d.addScaledVector(vel, -Math.min(3, sp / 40) / sp);
    u.uAuraDir.value.copy(_d.normalize());
  }

  dispose(): void {
    this.shell?.dispose();
    this.shell = null;
    this.material?.dispose();
    this.material = null;
  }
}
