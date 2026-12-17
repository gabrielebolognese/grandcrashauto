import * as THREE from 'three';
import type { CameraOverride, CameraOverridePose } from '../../game/contracts';
import type { WildcatSystem } from './System';
import type { FieldRec } from './Fields';

/** T7-N08 · `wildcat view orbit|deck|sea|top`: a director-style camera on the field (C / a drag takes it back). */
export type WildcatView = 'orbit' | 'deck' | 'sea' | 'top';

const _c = new THREE.Vector3();
const _t = new THREE.Vector3();
const _m = new THREE.Matrix4();
const UP = new THREE.Vector3(0, 1, 0);

export class WildcatCam implements CameraOverride {
  readonly owner = 'wildcat.view';
  blendIn = 1.2;
  blendOut = 1.2;
  cancellable = true;
  shake = true;
  private t = 0;

  constructor(private sys: WildcatSystem, private f: FieldRec, readonly view: WildcatView) {}

  pose(dt: number, out: CameraOverridePose): boolean {
    this.t += dt;
    const o = this.sys.ctx.origin.offset;
    const f = this.f;
    _c.set(f.ax - o.x, 40, f.az - o.z);
    const fire = f.state === 'fire';
    const s = this.sys.site(f);
    if (s?.rigReady) s.rig.toLocal(s.rig.wellbay.x, 40, s.rig.wellbay.z, _c);
    const a = this.t * 0.06 + f.yaw;
    switch (this.view) {
      case 'orbit': {
        const R = fire ? 520 : 420;
        out.pos.set(_c.x + Math.cos(a) * R, fire ? 140 : 110, _c.z + Math.sin(a) * R);
        _t.set(_c.x, fire ? 90 : 35, _c.z);
        out.fov = 50;
        break;
      }
      case 'deck': {
        if (s?.rigReady) s.rig.bodyToLocal(40, s.rig.dims.deckY + 22, 24, out.pos);
        else out.pos.set(_c.x + 40, 50, _c.z + 24);
        _t.set(_c.x, fire ? 110 : 60, _c.z);
        out.fov = 68;
        break;
      }
      case 'sea': {
        const R = Math.max(700, f.seaR + 250);
        out.pos.set(_c.x + Math.cos(a * 0.5) * R, 9, _c.z + Math.sin(a * 0.5) * R);
        _t.set(_c.x, fire ? 70 : 30, _c.z);
        out.fov = 42;
        break;
      }
      default: {
        out.pos.set(_c.x + 1, Math.max(650, f.seaR * 1.4), _c.z + 120);
        _t.set(_c.x, 0, _c.z);
        out.fov = 55;
      }
    }
    _m.lookAt(out.pos, _t, UP);
    out.quat.setFromRotationMatrix(_m);
    return true;
  }
}
