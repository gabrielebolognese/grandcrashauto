import * as THREE from 'three';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import type { PlaneSystem } from '../../plane/PlaneSystem';
import { newWaterInfo, waterInfoAbs } from '../../terrain/gen/water';
import { WC } from './config';
import { FieldIndex, type FieldRec } from './Fields';
import { Pipeline } from './Pipeline';
import { Drops, Puffs, Tufts } from './pools';
import { LEG_NAMES, LEG_XZ, Rig } from './Rig';
import { discMaterial, flameGeometry, flameMaterial, glowMaterial } from './shaders';
import { WildcatSound } from './sound';
import { Topple } from './Topple';
import { Life } from './Life';
import type { FieldInfo, FieldState, LegId, WildcatApi } from './types';

/**
 * T7-N08 · WILDCAT: the offshore oil fields. Owns the field index, the realised sites (≤ 2, phones 1), the shared
 * pools, the blowout → vapour cloud → fire column → burning sea → snuff chain, the topple, the pipeline's boiling
 * sea and the life on the field. See docs/part4/T7-N08.md.
 */

export interface Site {
  f: FieldRec;
  rig: Rig;
  column: THREE.Mesh;
  colMat: THREE.ShaderMaterial;
  colPower: number;
  sea: THREE.Mesh;
  seaMat: THREE.ShaderMaterial;
  boil: THREE.Mesh;
  boilMat: THREE.ShaderMaterial;
  topple: Topple | null;
  pipe: Pipeline | null;
  life: Life | null;
  rigReady: boolean;
  /** seconds this site has been realised */
  age: number;
}

const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _a = new THREE.Vector3();
const _wind = new THREE.Vector3();
const _wi = newWaterInfo();

export class WildcatSystem implements FeatureSystem, WildcatApi {
  readonly name = 'wildcat';
  readonly index: FieldIndex;
  readonly sites = new Map<FieldRec, Site>();
  puffs: Puffs | null = null;
  drops: Drops | null = null;
  tufts: Tufts | null = null;
  readonly sound: WildcatSound;
  private flareMat: THREE.ShaderMaterial | null = null;
  private glow: THREE.Points | null = null;
  private glowGeo: THREE.BufferGeometry | null = null;
  private glowVersion = -1;
  private flameGeo: THREE.BufferGeometry | null = null;
  private discGeo: THREE.BufferGeometry | null = null;
  private scanT = 0;
  private realiseT = 0;
  private tuftT = 0;
  private shipT = 0;
  private planeT = 0;
  private offs: (() => void)[] = [];
  private flashEl: HTMLDivElement | null = null;
  private flashT = 0;
  /** gas phase scratch per field id */
  private gas = new Map<string, { t: number; dur: number; spark: boolean; auto: boolean; sx: number; sz: number; cx: number; cz: number; r: number; emitT: number }>();
  /** burning-sea ships already set alight (ids) */
  private lit = new Set<string>();
  private smoke = new Map<string, number>();
  private phone = false;

  constructor(readonly ctx: GameContext) {
    this.index = new FieldIndex(ctx);
    this.sound = new WildcatSound(ctx);
    ctx.input.registerAction('wildcat.well', {
      label: 'Oil field: WELL ⚠ (blow out · ignite · snuff) within 600 m',
      keys: ['IntlBackslash', 'NumpadMultiply'],
      modes: 'all',
      when: () => this.wellReady(),
    });
    // pad SPECIAL3 only where no ungated action owns it (car lights / foot / heli)
    ctx.input.registerAction('wildcat.wellPad', { label: 'Oil field: WELL ⚠ (pad)', pad: ['SPECIAL3'], modes: ['car', 'foot', 'heli'], when: () => this.wellReady() });
    ctx.ui.addButton({
      id: 'wildcat.well', slot: 'context', label: 'WELL ⚠', icon: '🛢️', modes: 'all', priority: 2,
      visible: () => this.wellReady(),
      onPress: () => this.toast(this.wellAction()),
    });
  }

  init(): void {
    const ctx = this.ctx;
    this.phone = ctx.quality.isMobile || ctx.quality.level === 'low';
    this.flareMat = flameMaterial(false);
    this.flameGeo = flameGeometry(16, 10);
    this.discGeo = new THREE.CircleGeometry(1, 96).rotateX(-Math.PI / 2);
    this.puffs = new Puffs(ctx, this.phone ? 120 : 220);
    this.drops = new Drops(this.phone ? WC.dropsPhone : WC.dropsDesk);
    this.tufts = new Tufts(this.phone ? WC.tuftsPhone : WC.tuftsDesk);
    ctx.engine.scene.add(this.puffs.mesh, this.drops.mesh, this.tufts.mesh);
    this.glowGeo = new THREE.BufferGeometry();
    this.glowGeo.setAttribute('position', new THREE.Float32BufferAttribute(new Float32Array(3 * 32), 3));
    this.glowGeo.setAttribute('aSize', new THREE.Float32BufferAttribute(new Float32Array(32), 1));
    this.glowGeo.setDrawRange(0, 0);
    this.glow = new THREE.Points(this.glowGeo, glowMaterial());
    this.glow.name = 'wildcat:glows';
    this.glow.frustumCulled = false;
    this.glow.userData.noOriginShift = true;
    this.glow.userData.owner = 'wildcat';
    ctx.engine.scene.add(this.glow);
    const disc = discMaterial();
    warmMaterials(ctx, [
      { material: this.flareMat },
      { material: this.tufts.mat, instanced: true },
      { material: this.puffs.mat, instanced: 'color', geometry: this.puffs.mesh.geometry },
      { material: this.drops.material, instanced: true },
      { material: disc },
      { material: this.glow.material as THREE.Material, points: true, geometry: this.glowGeo },
    ]);
    // kept for the session: its program stays warm for every site's discs (never dispose a warm-up material early)
    this.spareDisc = disc;
    const ev = ctx.events;
    this.offs.push(
      ev.on('explosion', (e) => this.onSpark(e.position, e.radius, true)),
      ev.on('blast', (e) => this.onSpark(e.position, e.radius, true)),
      ev.on('damage.hit', (e) => {
        const s = e.input.source ?? '';
        if (s.startsWith('wildcat.')) return;
        this.onSpark(e.input.position, e.input.radius, e.input.kind === 'explosion');
      }),
      // a burning FPSO / shuttle tanker spills burning crude: it feeds the field's sea
      ev.on('shipFire', (e) => {
        for (const s of this.sites.values()) {
          const L = s.life;
          if (!L || (e.shipId !== L.fpso && e.shipId !== L.tanker)) continue;
          const f = s.f;
          const o = this.ctx.origin.offset;
          if (f.seaR < 80) {
            f.seaAx = e.position.x + o.x;
            f.seaAz = e.position.z + o.z;
            f.seaR = 80;
          }
          f.seaBurn = 1;
          this.seaFeedT.set(f.id, 60);
        }
      }),
      // N08-b: SH03 burning slicks (any holed tanker) and X04 fuel barrels blowing on the water join the sea
      ev.on('shipSlick', (e) => {
        const o = this.ctx.origin.offset;
        this.feedSea(e.position.x + o.x, e.position.z + o.z, e.size, true, 'slick');
      }),
      ev.on('explosives.barrel', (e) => {
        if (e.position.y > 12) return;
        const o = this.ctx.origin.offset;
        const ax = e.position.x + o.x, az = e.position.z + o.z;
        if (!this.overSea(ax, az)) return;
        this.feedSea(ax, az, 14, true, 'barrel');
      }),
      ev.on('originShift', () => {
        this.tuftT = 0;
        this.glowVersion = -1;
        for (const s of this.sites.values()) s.rig.place();
      }),
    );
    this.index.firstField();
  }
  private spareDisc: THREE.ShaderMaterial | null = null;

  // ─────────────────────────────── helpers ───────────────────────────────

  toast(text: string, ms = 2600): void {
    if (text) this.ctx.events.emit('toast', { text, ms });
  }

  /** the camera / focus as ABSOLUTE x, z (+ local y) */
  private focusAbs(out: THREE.Vector3): THREE.Vector3 {
    const f = this.ctx.control.active.focus ?? this.ctx.engine.camera.position;
    const o = this.ctx.origin.offset;
    return out.set(f.x + o.x, f.y, f.z + o.z);
  }

  /** world wind (LOCAL = world directions), at least 3 m/s so a plume always drifts somewhere */
  private wind(out: THREE.Vector3): THREE.Vector3 {
    const w = this.ctx.env.wind ?? (GLOBAL_UNIFORMS.uWind.value as THREE.Vector3);
    out.set(w.x, 0, w.z);
    const s = out.length();
    if (s < 3) {
      if (s < 0.01) out.set(0.8, 0, 0.6);
      out.setLength(3);
    }
    return out;
  }

  field(id?: string): FieldRec | null {
    if (id) return this.index.byId(id);
    const p = this.focusAbs(_a);
    return this.index.nearest(p.x, p.z);
  }

  private distTo(f: FieldRec): number {
    const p = this.focusAbs(_a);
    return Math.sqrt((p.x - f.ax) * (p.x - f.ax) + (p.z - f.az) * (p.z - f.az));
  }

  state(f: FieldRec): FieldState {
    const s = this.sites.get(f);
    if (s?.topple?.falling) return 'toppling';
    if (f.legs !== 0xf && popcount(f.legs) <= 2) return 'down';
    return f.state;
  }

  private wellReady(): boolean {
    const f = this.field();
    return !!f && this.distTo(f) < 600 && this.sites.get(f)?.rigReady === true;
  }

  /** WELL ⚠: calm → blow out → ignite → snuff → (capped) blow out again */
  wellAction(): string {
    const f = this.field();
    if (!f) return 'error: no oil field';
    if (f.state === 'gas') return this.ignite(f.id);
    if (f.state === 'fire') return this.snuff(f.id, true);
    return this.blowout(f.id);
  }

  // ─────────────────────────────── realisation ───────────────────────────────

  private realise(f: FieldRec): Site {
    const ctx = this.ctx;
    const rig = new Rig(ctx, f, this.flareMat);
    const colMat = flameMaterial(false);
    colMat.uniforms.uSpeed.value = 1.4;
    const column = new THREE.Mesh(this.flameGeo!, colMat);
    column.name = `wildcat:column:${f.id}`;
    column.frustumCulled = false;
    column.visible = false;
    column.renderOrder = 3;
    rig.root.add(column);
    const seaMat = discMaterial();
    const sea = new THREE.Mesh(this.discGeo!, seaMat);
    sea.name = `wildcat:sea:${f.id}`;
    sea.userData.noOriginShift = true;
    sea.userData.owner = 'wildcat';
    sea.frustumCulled = false;
    sea.visible = false;
    sea.renderOrder = 2;
    const boilMat = discMaterial();
    boilMat.uniforms.uMode.value = 1;
    const boil = new THREE.Mesh(this.discGeo!, boilMat);
    boil.name = `wildcat:boil:${f.id}`;
    boil.userData.noOriginShift = true;
    boil.userData.owner = 'wildcat';
    boil.frustumCulled = false;
    boil.visible = false;
    boil.renderOrder = 2;
    ctx.engine.scene.add(sea, boil);
    const site: Site = { f, rig, column, colMat, colPower: 0, sea, seaMat, boil, boilMat, topple: null, pipe: null, life: null, rigReady: false, age: 0 };
    this.sites.set(f, site);
    rig.build(() => this.onRigReady(site));
    ctx.events.emit('perf.prewarm' as never, { key: 'wildcat' } as never);
    return site;
  }

  private onRigReady(s: Site): void {
    s.rigReady = true;
    const f = s.f;
    this.registerDamage(s);
    for (let i = 0; i < 4; i++) s.rig.setLeg(i, (f.legs & (1 << i)) !== 0);
    // a field that was already down stays down (no re-topple)
    if (popcount(f.legs) <= 2 && f.legs !== 0xf) {
      s.rig.root.visible = true;
      s.rig.body.visible = false;
      s.rig.removeMainColliders();
    }
    s.pipe = new Pipeline(this.ctx, this, f);
    s.life = new Life(this.ctx, this, s);
  }

  private derealise(s: Site): void {
    for (const h of this.fires) h.stop();
    this.fires.length = 0;
    s.topple?.dispose();
    s.pipe?.dispose();
    s.life?.dispose();
    s.rig.dispose();
    s.colMat.dispose();
    s.seaMat.dispose();
    s.boilMat.dispose();
    s.sea.removeFromParent();
    s.boil.removeFromParent();
    this.sites.delete(s.f);
  }

  private registerDamage(s: Site): void {
    const D = this.ctx.damage;
    if (!D) return;
    const rig = s.rig;
    const f = s.f;
    const dims = rig.dims;
    const mk = (x: number, y: number, z: number, hx: number, hy: number, hz: number, hp: number, kind: 'structure' | 'misc', on: () => void) => {
      rig.toLocal(x, y, z, _v);
      const h = D.register({
        kind, material: 'metal', center: _v.clone(), half: new THREE.Vector3(hx, hy, hz), yaw: f.yaw, hp, owner: f,
        resist: { bullet: 0.25, fire: 0.2 },
        onHit: () => {},
        onDestroyed: () => on(),
      });
      rig.handles.push(h);
    };
    for (let i = 0; i < 4; i++) {
      if (!(f.legs & (1 << i))) continue;
      const [sx, sz] = LEG_XZ[i];
      mk((sx * dims.span) / 2, 6, (sz * dims.span) / 2, 5, 18, 5, WC.hpLeg, 'structure', () => this.legDown(f, i));
    }
    mk(rig.wellbay.x, rig.wellbay.y + 2, 0, 11, 6, 11, WC.hpWellbay, 'structure', () => {
      f.wellOpen = true;
      if (f.state === 'calm') this.blowout(f.id);
    });
    mk(rig.flareTip.x * 0.6, rig.flareTip.y * 0.8, 0, 22, 6, 4, WC.hpFlare, 'misc', () => {
      rig.flareAlive = false;
      this.ctx.fx.explosionEx?.({ position: rig.flareLocal(_w).clone(), radius: 14, kind: 'secondary', nearSurface: 'water' });
    });
    mk(rig.derrickBase.x, rig.derrickBase.y + 25, 0, 6, 25, 6, WC.hpDerrick, 'structure', () => s.topple?.done !== false && this.derrickFall(s));
    mk(-29, dims.deckY + 9, 0, 15, 10, 30, WC.hpDeck, 'structure', () => this.moduleFire(s, 0));
    mk(0, dims.deckY + 9, 0, 14, 10, 30, WC.hpDeck, 'structure', () => this.moduleFire(s, 1));
    mk(31, dims.deckY + 12, 0, 15, 13, 30, WC.hpQuarters, 'structure', () => this.moduleFire(s, 2));
  }

  private fires: { stop(): void }[] = [];
  private moduleFire(s: Site, i: number): void {
    const fx = this.ctx.fx;
    const m = s.rig.modules[i];
    if (!m || !fx.attachTrail || this.fires.length > 8) return;
    this.fires.push(fx.attachTrail(m, new THREE.Vector3([-29, 0, 31][i], s.rig.dims.deckY + 12, 0), { fire: 1, smoke: 1, size: 10 }));
    fx.explosionEx?.({ position: s.rig.toLocal([-29, 0, 31][i], s.rig.dims.deckY + 10, 0, new THREE.Vector3()), radius: 22, kind: 'secondary', nearSurface: 'water' });
  }

  private derrickFall(s: Site): void {
    if (!s.topple) s.topple = new Topple(this.ctx, this, s, -1, -1);
    s.topple.dropDerrick();
  }

  // ─────────────────────────────── the chain ───────────────────────────────

  blowout(id?: string): string {
    const f = this.field(id);
    if (!f) return 'error: no oil field discovered yet';
    if (f.state === 'gas') return `⚠ ${f.name}: already blowing gas`;
    if (f.state === 'fire') return `🔥 ${f.name}: the well is already on fire`;
    const s = this.sites.get(f);
    const rig = s?.rig;
    const wb = rig ? rig.toLocal(rig.wellbay.x, rig.wellbay.y, rig.wellbay.z, _v) : _v.set(f.ax - this.ctx.origin.offset.x, 30, f.az - this.ctx.origin.offset.z);
    const o = this.ctx.origin.offset;
    const sx = wb.x + o.x, sz = wb.z + o.z;
    const capped = f.capped && f.wellOpen;
    f.state = 'gas';
    f.stateT = 0;
    f.capped = false;
    f.wellOpen = true;
    this.gas.set(f.id, { t: 0, dur: capped ? Infinity : WC.gasMin + Math.random() * (WC.gasMax - WC.gasMin), spark: false, auto: !capped, sx, sz, cx: sx, cz: sz, r: 15, emitT: 0 });
    this.ctx.events.emit('wildcat.blowout', { field: f.id, position: wb.clone() });
    this.ctx.fx.steam?.(wb, 12);
    this.ctx.fx.explosionEx?.({ position: wb.clone(), radius: 8, kind: 'impact', light: false });
    return `⚠ ${f.name}: BLOWOUT · a gas cloud drifts downwind (it finds a spark in ${capped ? '… any spark' : '4–8 s'})`;
  }

  ignite(id?: string): string {
    const f = this.field(id);
    if (!f) return 'error: no oil field';
    if (f.state === 'fire') return `🔥 ${f.name}: already burning`;
    if (f.state !== 'gas') this.blowout(f.id);
    const g = this.gas.get(f.id);
    if (!g) return 'error: no gas';
    g.spark = true;
    return `🔥 ${f.name}: the cloud ignites…`;
  }

  /** The vapour cloud explosion → fire column. */
  private vce(f: FieldRec): void {
    const g = this.gas.get(f.id);
    this.gas.delete(f.id);
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    const cx = g ? (g.sx + g.cx) / 2 : f.ax;
    const cz = g ? (g.sz + g.cz) / 2 : f.az;
    const R = Math.max(90, Math.min(WC.plumeMaxR, g?.r ?? 120));
    const pos = new THREE.Vector3(cx - o.x, 22, cz - o.z);
    ctx.events.emit('wildcat.ignite', { field: f.id, position: pos, radius: R });
    this.quietT = ctx.engine.time + 1.5;
    ctx.fx.blast?.({ position: pos, tier: 'huge', radius: R, fireball: R * 0.45, impulse: WC.vceImpulse, sourceRef: f, source: 'wildcat.vce', shock: true });
    // the cloud burns everywhere at once: a ring of fireballs through the plume
    for (let k = 0; k < 7; k++) {
      const a = (k / 7) * Math.PI * 2 + Math.random();
      const r = R * (0.35 + 0.5 * Math.random());
      ctx.fx.explosionEx?.({ position: _v.set(pos.x + Math.cos(a) * r, 10 + Math.random() * 40, pos.z + Math.sin(a) * r).clone(), radius: 26 + Math.random() * 14, kind: 'secondary', nearSurface: 'water', light: k === 0 });
    }
    ctx.fx.flash?.(pos.x, 60, pos.z, 60, 2.2, R * 8);
    this.puffs?.clear();
    // planes inside the cloud
    const sky = (ctx as unknown as { skyTraffic?: { all(): readonly { id: number; pos: THREE.Vector3; gone?: boolean }[]; damage(id: number, part: string, e: number, kind?: string): void } }).skyTraffic;
    if (sky) for (const p of sky.all()) if (!p.gone && p.pos.distanceTo(pos) < R + 30) sky.damage(p.id, 'fuselageCenter', 300, 'explosion');
    this.playerPlaneDamage(pos, R + 30, 300, 'explosion');
    const d = this.distTo(f);
    if (d < WC.vceSlowNear) {
      ctx.game.slowMo(WC.vceSlowMo, WC.vceSlowS);
      this.screenFlash(1 - d / (WC.vceSlowNear * 1.4));
    }
    f.state = 'fire';
    f.stateT = 0;
    f.seaFed = true;
    if (f.seaR < 40) {
      f.seaR = 40;
      f.seaAx = cx * 0.3 + f.ax * 0.7;
      f.seaAz = cz * 0.3 + f.az * 0.7;
    }
    f.seaBurn = 1;
    // the black column's far plume (F10)
    const s = this.sites.get(f);
    const base = s ? s.rig.toLocal(s.rig.wellbay.x, 0, s.rig.wellbay.z, new THREE.Vector3()) : new THREE.Vector3(f.ax - o.x, 0, f.az - o.z);
    const pid = ctx.fx.plume?.({ position: base, kind: 'smoke', height: 2200, width: 800, life: 1200, glow: 1, source: 'wildcat' }) ?? 0;
    if (pid) this.smoke.set(f.id, pid);
  }

  /** `explosion` / `blast` / D01 hits: sparks for gas clouds, snuffs for fire columns */
  private onSpark(p: THREE.Vector3, radius: number, big: boolean): void {
    const o = this.ctx.origin.offset;
    const own = this.ctx.engine.time < this.quietT; // our own blasts (VCE, leg charges) never snuff
    for (const f of this.index.list) {
      if (f.state === 'gas') {
        const g = this.gas.get(f.id);
        if (g && inPlume(g, p.x + o.x, p.y, p.z + o.z)) g.spark = true;
      } else if (f.state === 'fire' && big && !own && radius >= WC.snuffRadius) {
        const s = this.sites.get(f);
        if (!s) continue;
        const r = s.rig;
        r.toLocal(r.wellbay.x, r.wellbay.y, r.wellbay.z, _w);
        if (p.distanceTo(_w) <= WC.snuffReach + 0.15 * radius) this.snuff(f.id);
      }
      if (f.seaSheenT > 0 && f.seaBurn < 0.3 && f.seaR > 5 && p.y < 40 && !own) {
        const dx = p.x + o.x - f.seaAx, dz = p.z + o.z - f.seaAz;
        if (dx * dx + dz * dz < (f.seaR + radius) * (f.seaR + radius)) this.lightSheen(f, p);
      }
      if (f.ruptured && f.boilBurnT <= 0 && f.valve >= 0) {
        const s = this.sites.get(f);
        const b = s?.pipe?.boilAbs(f.valve);
        if (b && (p.x + o.x - b.x) ** 2 + (p.z + o.z - b.z) ** 2 < WC.boilR * WC.boilR && p.y < 60) this.igniteBoil(f, b.x, b.z);
      }
    }
  }

  private quietT = 0;

  private igniteBoil(f: FieldRec, ax: number, az: number): void {
    f.boilBurnT = WC.boilFireS;
    this.quietT = this.ctx.engine.time + 0.6;
    const o = this.ctx.origin.offset;
    this.ctx.fx.blast?.({ position: new THREE.Vector3(ax - o.x, 6, az - o.z), tier: 'medium', radius: 40, sourceRef: f, source: 'wildcat.boil', shock: false });
    this.toast('🔥 the boiling sea catches fire');
  }

  /** Snuff: blow the column off the well (big charge at its base). `charge` = drop one there first (WELL ⚠). */
  snuff(id?: string, charge = false): string {
    const f = this.field(id);
    if (!f) return 'error: no oil field';
    if (f.state !== 'fire') return `${f.name}: nothing to snuff (no fire column)`;
    const s = this.sites.get(f);
    const ctx = this.ctx;
    const base = s ? s.rig.toLocal(s.rig.wellbay.x, s.rig.wellbay.y, s.rig.wellbay.z, new THREE.Vector3()) : new THREE.Vector3(f.ax - ctx.origin.offset.x, 30, f.az - ctx.origin.offset.z);
    f.state = 'calm';
    f.stateT = 0;
    f.capped = true;
    f.seaFed = false;
    if (charge) ctx.fx.blast?.({ position: base.clone().setY(base.y + 2), tier: 'huge', radius: 24, sourceRef: f, source: 'wildcat.snuff', fires: false });
    // the black mushroom ring
    const P = this.puffs;
    const o = ctx.origin.offset;
    if (P) {
      for (let k = 0; k < 28; k++) {
        const a = (k / 28) * Math.PI * 2;
        P.spawn(base.x + o.x + Math.cos(a) * 12, base.y + 10, base.z + o.z + Math.sin(a) * 12, Math.cos(a) * 9, 26 + Math.random() * 4, Math.sin(a) * 9, 14, 70, 0x18181a, 0.9, 11);
      }
      for (let k = 0; k < 10; k++) P.spawn(base.x + o.x, base.y + 20 + k * 8, base.z + o.z, 0, 20 + k * 0.6, 0, 18, 50, 0x232325, 0.8, 10);
    }
    this.sound.shot('whump', this.distTo(f), 1.4);
    ctx.events.emit('wildcat.snuffed', { field: f.id, position: base });
    this.toast(`🧯 ${f.name}: WELL CAPPED · the blast ripped the fire off the well (the sea burns out in ${WC.seaBurnOut} s)`, 4000);
    return `🧯 ${f.name}: snuffed`;
  }

  /** set the burning sea to r m now */
  sea(id?: string, r?: number): string {
    const f = this.field(id);
    if (!f) return 'error: no oil field';
    f.seaR = Math.max(20, Math.min(WC.seaMax, r ?? 600));
    f.seaBurn = 1;
    if (f.state !== 'fire') f.seaFed = false;
    f.seaAx = f.ax;
    f.seaAz = f.az;
    this.seaFeedT.set(f.id, 30);
    return `🔥 ${f.name}: the sea burns for ${Math.round(f.seaR)} m around the platform`;
  }
  private seaFeedT = new Map<string, number>();

  /** ABSOLUTE point over the open sea (no land under it) */
  private overSea(ax: number, az: number): boolean {
    return waterInfoAbs(ax, az, _wi).kind === 'sea';
  }

  /**
   * N08-b · crude joins a field's sea: a slick / barrel / spill at an ABSOLUTE point (size m) within reach of the
   * nearest field (its sea's edge + 120 m, or 1.5 km of the platform when the sea is out). The disc grows by the
   * spill's area and its centre leans toward it; burning = lit now, else an unlit sheen waits 4 min for a spark.
   */
  feedSea(ax: number, az: number, size: number, burning: boolean, why: string): boolean {
    let best: FieldRec | null = null;
    let bd = Infinity;
    for (const f of this.index.list) {
      const live = f.seaR > 1;
      const dx = ax - (live ? f.seaAx : f.ax), dz = az - (live ? f.seaAz : f.az);
      const d = Math.sqrt(dx * dx + dz * dz);
      const reach = live ? f.seaR + size + 120 : 1500;
      if (d < reach && d < bd) {
        bd = d;
        best = f;
      }
    }
    const f = best;
    if (!f) return false;
    const add = Math.max(10, size) * 2.2;
    if (f.seaR > 1) {
      const R2 = Math.min(WC.seaMax, Math.sqrt(f.seaR * f.seaR + add * add));
      const k = (add * add) / (R2 * R2);
      f.seaAx += (ax - f.seaAx) * k;
      f.seaAz += (az - f.seaAz) * k;
      f.seaR = R2;
    } else {
      f.seaAx = ax;
      f.seaAz = az;
      f.seaR = Math.max(25, add);
      f.seaBurn = 0;
    }
    f.seaJoins++;
    if (burning) {
      const wasLit = f.seaBurn > 0.3;
      f.seaBurn = 1;
      f.seaSheenT = 0;
      this.seaFeedT.set(f.id, Math.max(this.seaFeedT.get(f.id) ?? 0, why === 'barrel' ? 8 : 15));
      if (!wasLit && this.distTo(f) < 3000) this.toast(`🔥 ${f.name}: burning crude (${why}) joins the sea · it spreads`);
    } else {
      if (f.seaBurn < 0.05) f.seaBurn = 0.03;
      f.seaSheenT = Math.max(f.seaSheenT, WC.sheenS);
    }
    return true;
  }

  /** an unlit sheen catches: a spark inside it (LOCAL p) */
  private lightSheen(f: FieldRec, p: THREE.Vector3): void {
    f.seaBurn = 1;
    f.seaSheenT = 0;
    this.seaFeedT.set(f.id, 20);
    this.quietT = this.ctx.engine.time + 0.6;
    _w.set(p.x, 3, p.z);
    this.ctx.fx.blast?.({ position: _w.clone(), tier: 'medium', radius: Math.min(60, 20 + f.seaR * 0.1), sourceRef: f, source: 'wildcat.sheen', shock: false });
    this.toast(`🔥 ${f.name}: the crude on the water catches · ${Math.round(f.seaR)} m of sea on fire`);
  }

  topple(id?: string, legs?: LegId): string {
    const f = this.field(id);
    if (!f) return 'error: no oil field';
    const s = this.sites.get(f);
    if (!s?.rigReady) return `error: ${f.name} is not built (fly within 8 km first: wildcat ${f.n})`;
    if (s.topple && !s.topple.done) return `${f.name}: already toppling`;
    if (this.state(f) === 'down') return `${f.name}: already down`;
    const i = Math.max(0, LEG_NAMES.indexOf(legs ?? 'ne'));
    const j = (i + 1) % 4;
    // the legs blow one after another (charges going off)
    this.killLeg(s, i);
    setTimeout(() => this.killLeg(s, j), 450);
    return `💥 ${f.name}: legs ${LEG_NAMES[i].toUpperCase()} + ${LEG_NAMES[j].toUpperCase()} cut · TIMBER`;
  }

  private killLeg(s: Site, i: number): void {
    if (!(s.f.legs & (1 << i)) || !this.sites.has(s.f)) return;
    const rig = s.rig;
    const [sx, sz] = LEG_XZ[i];
    const p = rig.toLocal((sx * rig.dims.span) / 2, 4, (sz * rig.dims.span) / 2, new THREE.Vector3());
    this.quietT = this.ctx.engine.time + 0.6;
    this.ctx.fx.blast?.({ position: p, tier: 'medium', radius: 12, sourceRef: s.f, source: 'wildcat.leg', damage: false });
    this.legDown(s.f, i);
  }

  legDown(f: FieldRec, i: number): void {
    if (!(f.legs & (1 << i))) return;
    f.legs &= ~(1 << i);
    const s = this.sites.get(f);
    if (!s) return;
    s.rig.setLeg(i, false);
    this.sound.shot('groan', this.distTo(f), 1);
    const dead: number[] = [];
    for (let k = 0; k < 4; k++) if (!(f.legs & (1 << k))) dead.push(k);
    if (dead.length >= 2 && !(s.topple && !s.topple.done && s.topple.falling)) {
      s.topple?.dispose();
      s.topple = new Topple(this.ctx, this, s, dead[0], dead[1]);
      s.topple.start();
    } else if (dead.length === 1) this.toast(`⚠ ${f.name}: leg ${LEG_NAMES[i].toUpperCase()} is gone · one more and she goes over`);
  }

  rupture(id?: string, valve?: number): string {
    const f = this.field(id);
    if (!f) return 'error: no oil field';
    const s = this.sites.get(f);
    if (!s?.pipe) return `error: ${f.name} is not built (fly within 8 km first)`;
    return s.pipe.rupture(valve ?? 1);
  }

  reset(id?: string): string {
    const f = this.field(id);
    if (!f) return 'error: no oil field';
    const s = this.sites.get(f);
    f.state = 'calm';
    f.capped = false;
    f.wellOpen = false;
    f.seaR = 0;
    f.seaBurn = 0;
    f.seaFed = false;
    f.seaSheenT = 0;
    f.legs = 0xf;
    f.ruptured = false;
    f.valve = -1;
    f.boilBurnT = 0;
    this.gas.delete(f.id);
    const pid = this.smoke.get(f.id);
    if (pid) this.smoke.delete(f.id);
    for (const h of this.fires) h.stop();
    this.fires.length = 0;
    if (s) this.derealise(s);
    this.lit.clear();
    return `🛢️ ${f.name}: reset (rebuilding)`;
  }

  aerated(x: number, z: number): number {
    const o = this.ctx.origin.offset;
    for (const s of this.sites.values()) {
      const f = s.f;
      if (!f.ruptured || f.valve < 0 || !s.pipe) continue;
      const b = s.pipe.boilAbs(f.valve);
      if (!b) continue;
      const dx = x + o.x - b.x, dz = z + o.z - b.z;
      if (dx * dx + dz * dz < WC.boilR * WC.boilR) return WC.boilBuoyancy;
    }
    return 1;
  }

  private playerPlaneDamage(at: THREE.Vector3, r: number, dp: number, kind: 'explosion' | 'fire'): void {
    const ctx = this.ctx;
    const foc = ctx.control.active.focus;
    if (!foc || foc.distanceTo(at) > r) return;
    if (ctx.game.mode === 'plane') {
      const tr = (ctx.planes as unknown as PlaneSystem).currentTracked;
      if (tr) ctx.breakup.damagePart?.(tr, 'fuselageCenter', dp, { kind, at: foc, radius: 8, source: 'wildcat.fire' });
    } else if (ctx.game.mode === 'heli') {
      const H = (ctx.features as unknown as { heli?: { damageHeli(part: string, amount: number): boolean } }).heli;
      H?.damageHeli(Math.random() < 0.5 ? 'cabin' : 'engine', dp * 0.6);
    }
  }

  private screenFlash(k: number): void {
    if (k <= 0) return;
    if (!this.flashEl) {
      const el = document.createElement('div');
      el.className = 'wildcat-flash keep';
      el.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:40;background:radial-gradient(circle at 50% 55%, rgba(255,214,120,0.95), rgba(255,110,20,0.85) 45%, rgba(170,40,0,0.7));opacity:0;';
      document.body.appendChild(el);
      this.flashEl = el;
    }
    this.flashT = Math.min(1, Math.max(0.35, k));
  }

  // ─────────────────────────────── per frame ───────────────────────────────

  update(dt: number): void {
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    const cam = ctx.engine.camera.position;
    const camAx = cam.x + o.x, camAz = cam.z + o.z;
    const wind = this.wind(_wind);
    this.scanT -= dt;
    if (this.scanT <= 0) {
      this.scanT = 2;
      const p = this.focusAbs(_a);
      this.index.scan(p.x, p.z, 2);
    }
    this.realiseT -= dt;
    if (this.realiseT <= 0) {
      this.realiseT = 1;
      this.manage(camAx, camAz);
    }
    // every field's slow state (cheap: also for the far ones)
    let flare = 0, hiss = 0, hissP = 0, roar = 0;
    for (const f of this.index.list) {
      f.stateT += dt;
      const s = this.sites.get(f);
      const d = Math.sqrt((camAx - f.ax) ** 2 + (camAz - f.az) ** 2);
      const att = 1 / (1 + d / 250);
      if (s?.rig.flareAlive && s.rigReady && this.state(f) !== 'down') flare = Math.max(flare, att);
      if (f.state === 'gas') this.stepGas(f, dt, wind, s);
      if (f.state === 'gas') {
        const g = this.gas.get(f.id);
        hiss = Math.max(hiss, att * 1.5);
        hissP = Math.max(hissP, g ? Math.min(1, g.t / 8) : 0);
      }
      if (f.state === 'fire') roar = Math.max(roar, Math.min(1, att * 2.2));
      this.stepSea(f, dt, wind);
      if (f.boilBurnT > 0) f.boilBurnT -= dt;
    }
    this.sound.frame(flare, hiss, hissP, roar);
    for (const s of this.sites.values()) this.stepSite(s, dt, wind, o.x, o.z);
    this.puffs?.update(dt, o.x, o.z, wind.x, wind.z);
    this.drops?.update(dt, o.x, o.z);
    this.tuftT -= dt;
    if (this.tuftT <= 0) {
      this.tuftT = 0.5;
      this.layoutTufts(camAx, camAz, o.x, o.z);
    }
    this.shipT -= dt;
    if (this.shipT <= 0) {
      this.shipT = 1;
      this.shipsInFire();
    }
    this.planeT -= dt;
    if (this.planeT <= 0) {
      this.planeT = 0.5;
      this.columnHits();
    }
    this.updateGlows(o.x, o.z);
  }

  uiUpdate(realDt: number): void {
    if (this.flashEl) {
      if (this.flashT > 0) this.flashT = Math.max(0, this.flashT - realDt * 0.9);
      const op = this.flashT * this.flashT;
      const s = op < 0.003 ? '0' : op.toFixed(3);
      if (this.flashEl.style.opacity !== s) this.flashEl.style.opacity = s;
    }
    const inp = this.ctx.input;
    if (inp.pressed('wildcat.well') || inp.pressed('wildcat.wellPad')) this.toast(this.wellAction());
  }

  private manage(camAx: number, camAz: number): void {
    const max = this.phone ? WC.maxRealisedPhone : WC.maxRealised;
    // drop far ones
    for (const s of this.sites.values()) {
      const d = Math.sqrt((camAx - s.f.ax) ** 2 + (camAz - s.f.az) ** 2);
      if (d > WC.dropDist && !(s.f === this.keep && this.ctx.engine.time < this.keepT)) this.derealise(s);
    }
    // nearest first
    let best: FieldRec | null = null;
    let bd = WC.realiseDist;
    for (const f of this.index.list) {
      if (this.sites.has(f)) continue;
      const d = Math.sqrt((camAx - f.ax) ** 2 + (camAz - f.az) ** 2);
      if (d < bd) {
        bd = d;
        best = f;
      }
    }
    if (best) {
      if (this.sites.size >= max) {
        // swap out the farthest if the new one is nearer
        let far: Site | null = null;
        let fd = -1;
        for (const s of this.sites.values()) {
          const d = Math.sqrt((camAx - s.f.ax) ** 2 + (camAz - s.f.az) ** 2);
          if (d > fd) {
            fd = d;
            far = s;
          }
        }
        if (far && fd > bd + 500) this.derealise(far);
        else return;
      }
      this.realise(best);
    }
  }

  private stepGas(f: FieldRec, dt: number, wind: THREE.Vector3, s: Site | undefined): void {
    const g = this.gas.get(f.id);
    if (!g) return;
    g.t += dt;
    g.r = Math.min(WC.plumeMaxR, 15 + g.t * 22);
    const ws = wind.length();
    const drift = Math.min(g.t * ws, WC.plumeMaxR * 1.6);
    g.cx = g.sx + (wind.x / ws) * drift;
    g.cz = g.sz + (wind.z / ws) * drift;
    // puffs from the wellbay
    g.emitT -= dt;
    if (g.emitT <= 0 && this.puffs) {
      g.emitT = this.phone ? 0.14 : 0.07;
      const r = Math.random() * 6;
      this.puffs.spawn(g.sx + (Math.random() - 0.5) * r, 30 + Math.random() * 6, g.sz + (Math.random() - 0.5) * r, wind.x * 0.6 + (Math.random() - 0.5) * 6, 1 + Math.random() * 2.5, wind.z * 0.6 + (Math.random() - 0.5) * 6, 6, Math.min(70, 12 + g.r * 0.4), 0xdfe8dc, 0.32, 9);
    }
    // sparks: the flare, a burning sea, the clock
    if (s?.rigReady && s.rig.flareAlive && g.auto) {
      const t = s.rig.flareLocal(_v);
      const o = this.ctx.origin.offset;
      if (inPlume(g, t.x + o.x, t.y, t.z + o.z)) g.spark = true;
    }
    if (f.seaBurn > 0.3 && f.seaR > 20 && (g.cx - f.seaAx) ** 2 + (g.cz - f.seaAz) ** 2 < (f.seaR + g.r) ** 2) g.spark = true;
    if (g.t > g.dur) g.spark = true;
    if (g.spark && g.t > 0.6) this.vce(f);
  }

  private stepSea(f: FieldRec, dt: number, wind: THREE.Vector3): void {
    const fed = this.seaFeedT.get(f.id) ?? 0;
    if (fed > 0) this.seaFeedT.set(f.id, fed - dt);
    if (f.seaR <= 0) return;
    if (f.seaFed || fed > 0) {
      if (f.state === 'fire' || fed > 0) f.seaR = Math.min(WC.seaMax, f.seaR + WC.seaGrow * (f.state === 'fire' ? 1 : 0.5) * dt);
      f.seaBurn = Math.min(1, f.seaBurn + dt * 0.5);
    } else if (f.seaSheenT > 0 && f.seaBurn <= 0.05) {
      // an unlit sheen: it waits for a spark, then thins away
      f.seaSheenT -= dt;
      if (f.seaSheenT <= 0) f.seaBurn = 0;
    } else {
      f.seaBurn -= dt / WC.seaBurnOut;
      if (f.seaBurn <= 0) {
        f.seaBurn = 0;
        f.seaR = Math.max(0, f.seaR - dt * 20);
      }
    }
    // drifts with the wind (3 %)
    f.seaAx += wind.x * WC.seaDrift * dt;
    f.seaAz += wind.z * WC.seaDrift * dt;
  }

  private stepSite(s: Site, dt: number, wind: THREE.Vector3, ox: number, oz: number): void {
    const f = s.f;
    s.age += dt;
    const night = this.ctx.env.nightFactor;
    s.rig.update(dt, wind.x, wind.z, night > 0.25 && this.state(f) !== 'down');
    s.topple?.update(dt);
    s.pipe?.update(dt, ox, oz);
    s.life?.update(dt);
    // the fire column
    const want = f.state === 'fire' ? 1 : 0;
    s.colPower += (want - s.colPower) * Math.min(1, dt * (want ? 0.8 : 14));
    const on = s.colPower > 0.01;
    s.column.visible = on && s.rigReady;
    if (on && s.rigReady) {
      const r = s.rig;
      s.column.position.set(r.wellbay.x, Math.max(0.5, r.wellbay.y - 2), r.wellbay.z);
      const h = WC.columnH * (0.4 + 0.6 * s.colPower);
      s.column.scale.set(WC.columnR * (0.8 + 0.4 * s.colPower), h, WC.columnR * (0.8 + 0.4 * s.colPower));
      s.colMat.uniforms.uPower.value = Math.min(1, s.colPower * 1.3);
      (s.colMat.uniforms.uBend.value as THREE.Vector3).set(wind.x * 2.5, 0, wind.z * 2.5);
      if (f.state === 'fire' && this.drops) {
        r.toLocal(r.wellbay.x, 0, r.wellbay.z, _v);
        const n = Math.random() < dt * 30 ? 1 + ((Math.random() * 2) | 0) : 0;
        if (n) this.drops.emit(n, _v.x + ox, _v.z + oz, 40, WC.columnH, WC.columnR);
      }
    }
    // burning sea disc
    s.sea.visible = f.seaR > 1;
    if (s.sea.visible) {
      s.sea.position.set(f.seaAx - ox, 0.3, f.seaAz - oz);
      s.sea.scale.set(f.seaR, 1, f.seaR);
      s.seaMat.uniforms.uR.value = f.seaR;
      s.seaMat.uniforms.uBurn.value = Math.max(0, f.seaBurn);
      s.seaMat.uniforms.uAlpha.value = Math.min(1, f.seaR / 30);
    }
    // boiling sea
    const b = f.ruptured && f.valve >= 0 ? s.pipe?.boilAbs(f.valve) : null;
    s.boil.visible = !!b;
    if (b) {
      s.boil.position.set(b.x - ox, 0.35, b.z - oz);
      s.boil.scale.set(WC.boilR, 1, WC.boilR);
      s.boilMat.uniforms.uR.value = WC.boilR;
      s.boilMat.uniforms.uBurn.value = f.boilBurnT > 0 ? Math.min(1, f.boilBurnT / 5) : 0;
      if (this.puffs && Math.random() < dt * (this.phone ? 6 : 14)) {
        const a = Math.random() * Math.PI * 2;
        const r = Math.sqrt(Math.random()) * WC.boilR * 0.9;
        this.puffs.spawn(b.x + Math.cos(a) * r, 0.5, b.z + Math.sin(a) * r, 0, 2 + Math.random() * 3, 0, 2, 9 + Math.random() * 6, 0xf4fbff, 0.55, 2.5);
      }
    }
  }

  private layoutTufts(camAx: number, camAz: number, ox: number, oz: number): void {
    const T = this.tufts;
    if (!T) return;
    // the nearest burning disc (sea or a burning boil)
    let best: { x: number; z: number; R: number; burn: number } | null = null;
    let bd = Infinity;
    for (const s of this.sites.values()) {
      const f = s.f;
      if (f.seaR > 5 && f.seaBurn > 0.02) {
        const d = Math.sqrt((camAx - f.seaAx) ** 2 + (camAz - f.seaAz) ** 2) - f.seaR;
        if (d < bd) {
          bd = d;
          best = { x: f.seaAx, z: f.seaAz, R: f.seaR, burn: f.seaBurn };
        }
      }
      if (f.boilBurnT > 0 && f.valve >= 0) {
        const b = s.pipe?.boilAbs(f.valve);
        if (b) {
          const d = Math.sqrt((camAx - b.x) ** 2 + (camAz - b.z) ** 2) - WC.boilR;
          if (d < bd) {
            bd = d;
            best = { x: b.x, z: b.z, R: WC.boilR, burn: Math.min(1, f.boilBurnT / 5) };
          }
        }
      }
    }
    if (!best || bd > 4000) {
      T.mesh.count = 0;
      return;
    }
    T.layout(best.x, best.z, best.R, camAx, camAz, best.burn, ox, oz, WC.tuftSpacing);
  }

  /** ships in a burning sea catch fire (SH03), ships in a boiling sea lose the rails (they sink in the froth) */
  private shipsInFire(): void {
    const S = this.ctx.ships as unknown as { list(): readonly { id: string; ax: number; az: number; visual: unknown }[]; rec(id: string): unknown; cripple(r: unknown): void; realRail(r: unknown): { mode: string } | null; sink: { fire(r: unknown, section: string): string } } | undefined;
    if (!S?.list) return;
    for (const sh of S.list()) {
      if (!sh.visual) continue;
      for (const s of this.sites.values()) {
        const f = s.f;
        if (f.seaR > 20 && f.seaBurn > 0.3 && !this.lit.has(sh.id)) {
          if ((sh.ax - f.seaAx) ** 2 + (sh.az - f.seaAz) ** 2 < (f.seaR * 0.95) ** 2) {
            const r = S.rec(sh.id);
            if (r) {
              this.lit.add(sh.id);
              S.sink.fire(r, Math.random() < 0.5 ? 'bow' : 'mid');
            }
          }
        }
        if (f.ruptured && f.valve >= 0) {
          const b = s.pipe?.boilAbs(f.valve);
          if (b && (sh.ax - b.x) ** 2 + (sh.az - b.z) ** 2 < WC.boilR * WC.boilR) {
            const r = S.rec(sh.id);
            const rail = r ? S.realRail(r) : null;
            if (r && rail && rail.mode === 'rail') S.cripple(r);
          }
        }
      }
    }
  }

  /** planes / helis inside a fire column: damage every 0.5 s; D01 fire at its base */
  private columnHits(): void {
    const ctx = this.ctx;
    const sky = (ctx as unknown as { skyTraffic?: { all(): readonly { id: number; pos: THREE.Vector3; gone?: boolean }[]; damage(id: number, part: string, e: number, kind?: string): void } }).skyTraffic;
    for (const s of this.sites.values()) {
      if (s.f.state !== 'fire' || !s.rigReady) continue;
      const r = s.rig;
      r.toLocal(r.wellbay.x, 0, r.wellbay.z, _v);
      const R = WC.columnR * 2.2;
      const H = WC.columnH * 1.15;
      if (sky) {
        for (const p of sky.all()) {
          if (p.gone) continue;
          const dx = p.pos.x - _v.x, dz = p.pos.z - _v.z;
          if (dx * dx + dz * dz < R * R && p.pos.y < H && p.pos.y > -2) sky.damage(p.id, 'fuselageCenter', WC.columnPlaneDp, 'fire');
        }
      }
      const foc = ctx.control.active.focus;
      if (foc) {
        const dx = foc.x - _v.x, dz = foc.z - _v.z;
        if (dx * dx + dz * dz < R * R && foc.y < H && foc.y > 0) {
          _w.copy(foc);
          this.playerPlaneDamage(_w, 1e9, WC.columnPlaneDp, 'fire');
          const plane = ctx.planes.visual?.root;
          if (plane && ctx.game.mode === 'plane' && ctx.fx.attachTrail && !this.planeTrail) {
            this.planeTrail = ctx.fx.attachTrail(plane, new THREE.Vector3(0, 0, -2), { fire: 1, smoke: 1, size: 3 });
            setTimeout(() => {
              this.planeTrail?.stop();
              this.planeTrail = null;
            }, 8000);
          }
        }
      }
      ctx.damage?.apply({ position: _w.set(_v.x, r.wellbay.y, _v.z), radius: 26, impulse: 0, damage: 18, kind: 'fire', source: 'wildcat.column', sourceRef: s.f, noDedupe: true, push: false });
    }
  }
  private planeTrail: { stop(): void } | null = null;

  /** far flare glows (fields not built + built ones beyond 3 km) */
  private updateGlows(ox: number, oz: number): void {
    const g = this.glowGeo;
    if (!g) return;
    const P = g.getAttribute('position') as THREE.BufferAttribute;
    const S = g.getAttribute('aSize') as THREE.BufferAttribute;
    let n = 0;
    for (const f of this.index.list) {
      if (n >= 32) break;
      const s = this.sites.get(f);
      if (s?.rigReady && this.state(f) === 'down') continue;
      const fire = f.state === 'fire';
      P.setXYZ(n, f.ax - ox, fire ? 90 : 95, f.az - oz);
      S.setX(n, fire ? 9 : s?.rigReady ? 0 : 2.2);
      n++;
    }
    if (n !== g.drawRange.count || this.glowVersion !== this.index.version) {
      this.glowVersion = this.index.version;
    }
    g.setDrawRange(0, n);
    P.needsUpdate = true;
    S.needsUpdate = true;
  }

  // ─────────────────────────────── api / agent ───────────────────────────────

  infoOf(f: FieldRec): FieldInfo {
    return { id: f.id, name: f.name, x: Math.round(f.ax), z: Math.round(f.az), depth: Math.round(f.depth), state: this.state(f), seaRadius: Math.round(f.seaR), legs: popcount(f.legs), ruptured: f.ruptured, capped: f.capped, realised: !!this.sites.get(f)?.rigReady };
  }

  fields(): FieldInfo[] {
    return this.index.list.map((f) => this.infoOf(f));
  }

  nearest(ax: number, az: number): FieldInfo | null {
    const f = this.index.nearest(ax, az);
    return f ? this.infoOf(f) : null;
  }

  info(): unknown {
    const f = this.field();
    return {
      fields: this.index.list.slice(0, 12).map((x) => {
        const i = this.infoOf(x);
        return { id: i.id, x: i.x, z: i.z, state: i.state, seaRadius: i.seaRadius, sheen: x.seaSheenT > 0 && x.seaBurn < 0.3, joins: x.seaJoins, legs: i.legs, ruptured: i.ruptured, capped: i.capped };
      }),
      nearest: f ? { id: f.id, name: f.name, dist: Math.round(this.distTo(f)) } : null,
      realised: [...this.sites.keys()].map((x) => x.id),
      shuttle: f ? (this.sites.get(f)?.life?.shuttle.info() ?? null) : null,
      evac: f ? (this.sites.get(f)?.life?.evac.info() ?? null) : null,
    };
  }

  /** the site of a field (built or building) */
  site(f: FieldRec): Site | undefined {
    return this.sites.get(f);
  }

  /** force-build a field now (teleports) */
  private keep: FieldRec | null = null;
  private keepT = 0;
  ensure(f: FieldRec): Site {
    this.keep = f;
    this.keepT = this.ctx.engine.time + 15;
    return this.sites.get(f) ?? this.realise(f);
  }

  dispose(): void {
    for (const off of this.offs) off();
    this.offs.length = 0;
    for (const s of [...this.sites.values()]) this.derealise(s);
    for (const h of this.fires) h.stop();
    this.fires.length = 0;
    this.index.dispose();
    this.puffs?.dispose();
    this.drops?.dispose();
    this.tufts?.dispose();
    this.glow?.removeFromParent();
    this.glowGeo?.dispose();
    (this.glow?.material as THREE.Material | undefined)?.dispose();
    this.flareMat?.dispose();
    this.flameGeo?.dispose();
    this.discGeo?.dispose();
    this.spareDisc?.dispose();
    this.flashEl?.remove();
    this.flashEl = null;
    this.sound.dispose();
  }
}

function inPlume(g: { sx: number; sz: number; cx: number; cz: number; r: number }, x: number, y: number, z: number): boolean {
  if (y > g.r + 50) return false;
  const dx = g.cx - g.sx, dz = g.cz - g.sz;
  const L = dx * dx + dz * dz;
  const t = L > 0 ? Math.max(0, Math.min(1, ((x - g.sx) * dx + (z - g.sz) * dz) / L)) : 0;
  const px = g.sx + dx * t - x, pz = g.sz + dz * t - z;
  const rr = g.r * (0.35 + 0.65 * t);
  return px * px + pz * pz < rr * rr;
}

export function popcount(n: number): number {
  let c = 0;
  for (let i = 0; i < 4; i++) if (n & (1 << i)) c++;
  return c;
}
