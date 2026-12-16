import * as THREE from 'three';
import { CONFIG } from '../config';
import type { GameContext } from '../game/contracts';
import { materialVariantsOf } from './materialVariants';

/**
 * Z03 · Draw-call X-ray. `auditFrame(ctx)` renders ONE extra frame with `renderer.renderBufferDirect` wrapped (the
 * shadow pass calls it too, with scene === null) and records every real draw (info.render.calls moved): owner, pass,
 * geometry, material, triangles, instancing. Then:
 *   byOwner   draws / tris / shadow draws / programs (the owner's materials + their Z02 variants) / distinct materials
 *             and geometries / instanced draws and instances, most draws first
 *   flags     'instance'  the same (geometry, material) drawn ≥ 4× as separate meshes → one InstancedMesh
 *             'merge'     one owner draws one material ≥ 12× with ≥ 6 different small geometries → merge them per chunk
 *             'share'     ≥ 2 drawn materials with identical type + params → one shared material (core/materials.ts)
 *             'casters'   shadow-pass draws > CONFIG.perf.audit.maxShadowDraws (60) → too many shadow casters
 *             'budget'    an owner over its main-pass draw target (CONFIG.perf.audit.budgets, medium quality)
 *             'untagged'  top-level scene children without an owner (see below)
 *   untagged  top-level scene children whose subtree has no `userData.owner` / `perfOwner` (Perf.tagAdds stamps
 *             perfOwner on everything added while a system / feature / command runs; the Z03 convention: a module or
 *             feature sets `userData.owner = '<feature | module>'` on what it adds itself, e.g. from a worker callback)
 * Debug only (~1 frame + a few ms of bookkeeping, allocates). Used by the `draws` command, the ?debug "Draws"
 * section, `?xray` (ui/debug/xray.ts) and scripts/perf/audit.mjs. Owner: T1.
 */

export type AuditPass = 'main' | 'shadow';

export interface AuditOwner {
  owner: string;
  /** Main-pass draw calls (incl. post / transmission passes of the main scene). */
  draws: number;
  tris: number;
  shadowDraws: number;
  shadowTris: number;
  /** Shader programs this owner's materials use (incl. their per-kind variants). */
  programs: number;
  materials: number;
  geometries: number;
  /** Draws of InstancedMesh / BatchedMesh, and the instances they drew. */
  instancedDraws: number;
  instances: number;
  /** Main-pass draw target from CONFIG.perf.audit.budgets (0 = none). */
  budget: number;
  /** What draws: object paths with numbers folded to '#' ("world-root/chunk #,#") and their main draws, top 8. */
  kinds: [string, number][];
}

export type AuditFlagKind = 'instance' | 'merge' | 'share' | 'casters' | 'budget' | 'untagged';

export interface AuditFlag {
  kind: AuditFlagKind;
  /** The owner to fix it (several: comma-separated, biggest share first). */
  owner: string;
  /** Draws / materials involved. */
  count: number;
  text: string;
  /** Up to 8 object names / paths (instance + merge flags), for finding them in the code. */
  objects?: string[];
}

export interface AuditUntagged {
  name: string;
  type: string;
  draws: number;
  tris: number;
}

export interface AuditReport {
  at: string;
  quality: string;
  mobile: boolean;
  /** Camera position, ABSOLUTE (local + origin offset). */
  camera: { x: number; y: number; z: number };
  /** renderer.info.render after the audited frame (all passes). */
  calls: number;
  tris: number;
  mainDraws: number;
  shadowDraws: number;
  /** renderer.info.programs.length (every program alive). */
  programs: number;
  byOwner: AuditOwner[];
  flags: AuditFlag[];
  untagged: AuditUntagged[];
  /** Bookkeeping cost of the audit itself (ms, render included). */
  ms: number;
}

/** One recorded draw (kept only during the audit; xray reads the same shape). */
interface Draw {
  owner: string;
  pass: AuditPass;
  geometry: THREE.BufferGeometry;
  material: THREE.Material;
  object: THREE.Object3D;
  tris: number;
  instanced: boolean;
  instances: number;
}

type RBD = (camera: unknown, scene: unknown, geometry: THREE.BufferGeometry, material: THREE.Material, object: THREE.Object3D, group: unknown) => void;
type Renderer = THREE.WebGLRenderer & { renderBufferDirect: RBD };

// ─────────────────────────────── owners ───────────────────────────────
/** The top-level scene child of the last drawOwnerOf() call that came back untagged (else null). */
let lastTop: THREE.Object3D | null = null;

/**
 * The draw-call owner of an object: `userData.owner` (Z03 convention) or `userData.perfOwner` (Perf.tagAdds) of the
 * nearest tagged ancestor; untagged = `untagged:<top-level name | type>/<geometry type>`; outside the main scene graph
 * (full-screen post passes, helper scenes) = 'postfx'.
 */
export function drawOwnerOf(o: THREE.Object3D | null): string {
  lastTop = null;
  let x = o;
  let below: THREE.Object3D | null = null;
  while (x) {
    const u = x.userData;
    if (u) {
      if (typeof u.owner === 'string' && u.owner) return u.owner;
      if (typeof u.perfOwner === 'string' && u.perfOwner !== 'untagged') return u.perfOwner;
    }
    if ((x as THREE.Scene).isScene) {
      const t = below ?? x;
      lastTop = t;
      const geo = (o as THREE.Mesh | null)?.geometry?.type ?? '';
      return `untagged:${t.name || t.type}${geo ? '/' + geo : ''}`;
    }
    below = x;
    x = x.parent;
  }
  return 'postfx';
}

/** A short readable path for an object ("Parent/child[3]"), for flags. */
function pathOf(o: THREE.Object3D): string {
  const parts: string[] = [];
  let x: THREE.Object3D | null = o;
  for (let i = 0; x && !(x as THREE.Scene).isScene && i < 4; i++, x = x.parent) parts.push(x.name || x.type);
  return parts.reverse().join('/');
}

// ─────────────────────────────── material signatures (share me) ───────────────────────────────
const SIG_KEYS = [
  'color', 'emissive', 'emissiveIntensity', 'specular', 'shininess', 'roughness', 'metalness', 'flatShading', 'vertexColors',
  'transparent', 'opacity', 'side', 'alphaTest', 'wireframe', 'depthWrite', 'depthTest', 'colorWrite', 'blending', 'fog',
  'toneMapped', 'dithering', 'premultipliedAlpha', 'alphaToCoverage', 'polygonOffset', 'polygonOffsetFactor', 'polygonOffsetUnits',
  'map', 'normalMap', 'emissiveMap', 'alphaMap', 'roughnessMap', 'metalnessMap', 'aoMap', 'envMap', 'lightMap', 'bumpMap',
  'displacementMap', 'specularMap', 'gradientMap', 'envMapIntensity', 'reflectivity', 'refractionRatio', 'combine',
  'clearcoat', 'clearcoatRoughness', 'transmission', 'thickness', 'ior', 'sheen', 'sheenColor', 'iridescence',
  'specularColor', 'specularIntensity', 'attenuationColor', 'attenuationDistance', 'size', 'sizeAttenuation', 'linewidth',
  'dashSize', 'gapSize', 'scale', 'visible',
] as const;

const BUILTIN_HOOK = THREE.Material.prototype.onBeforeCompile;

function valueSig(v: unknown): string {
  if (v === null || v === undefined) return '-';
  if (typeof v === 'number') return Number.isInteger(v) ? String(v) : v.toFixed(4);
  if (typeof v === 'boolean') return v ? '1' : '0';
  if ((v as THREE.Color).isColor) return (v as THREE.Color).getHexString();
  if ((v as THREE.Texture).isTexture) return (v as THREE.Texture).uuid.slice(0, 8);
  return typeof v;
}

/** Hash of a string (hook sources). */
function hashStr(s: string): string {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return (h >>> 0).toString(36);
}

/** Type + every parameter that changes the look or the program; null = never shareable by params (ShaderMaterial). */
export function materialSignature(m: THREE.Material): string | null {
  if ((m as THREE.ShaderMaterial).isShaderMaterial) return null;
  const rec = m as unknown as Record<string, unknown>;
  let s = m.type;
  for (const k of SIG_KEYS) if (k in rec) s += '|' + valueSig(rec[k]);
  const ck = m.customProgramCacheKey();
  if (m.onBeforeCompile !== BUILTIN_HOOK) s += '|hook:' + hashStr(m.onBeforeCompile.toString()) + ':' + ck.length;
  if (m.defines) s += '|def:' + hashStr(JSON.stringify(m.defines));
  return s;
}

/** "MeshStandardMaterial #ffb38a r0.9 m0" (flags). */
function materialLabel(m: THREE.Material): string {
  const r = m as unknown as { color?: THREE.Color; roughness?: number; metalness?: number; vertexColors?: boolean; transparent?: boolean; opacity?: number };
  return `${m.type.replace('Material', '')}${m.name ? ` "${m.name}"` : ''}${r.color ? ' #' + r.color.getHexString() : ''}${r.roughness !== undefined ? ' r' + +r.roughness.toFixed(2) : ''}${r.metalness !== undefined ? ' m' + +r.metalness.toFixed(2) : ''}${r.vertexColors ? ' vc' : ''}${r.transparent ? ` α${+(r.opacity ?? 1).toFixed(2)}` : ''}${m.onBeforeCompile !== BUILTIN_HOOK ? ' (hooked: check its uniforms)' : ''}`;
}

function geometryLabel(g: THREE.BufferGeometry): string {
  const n = g.index ? g.index.count / 3 : (g.attributes.position?.count ?? 0) / 3;
  return `${g.name || g.type} ${Math.round(n)} tris`;
}

// ─────────────────────────────── the audit ───────────────────────────────
/**
 * Wrap renderBufferDirect for one call of `render` (default: the engine's normal frame, post chain included) and
 * hand every real draw to `onDraw`. Restored in `finally`. Shared by auditFrame and ui/debug/xray.ts.
 */
export function withDrawHook(renderer: THREE.WebGLRenderer, onDraw: (pass: AuditPass, geometry: THREE.BufferGeometry, material: THREE.Material, object: THREE.Object3D, tris: number) => void, render: () => void): void {
  const r = renderer as Renderer;
  const orig = r.renderBufferDirect;
  const info = r.info.render;
  r.renderBufferDirect = function (this: unknown, camera, scene, geometry, material, object, group) {
    const c0 = info.calls;
    const t0 = info.triangles;
    orig.call(this, camera, scene, geometry, material, object, group);
    if (info.calls !== c0) onDraw(scene === null ? 'shadow' : 'main', geometry, material, object, info.triangles - t0);
  };
  try {
    render();
  } finally {
    r.renderBufferDirect = orig;
  }
}

function budgets(): Record<string, number> {
  return CONFIG.perf.audit?.budgets ?? {};
}

function auditCfg(): { instanceMin: number; mergeMin: number; maxShadowDraws: number } {
  const a = CONFIG.perf.audit;
  return { instanceMin: a?.instanceMin ?? 4, mergeMin: a?.mergeMin ?? 12, maxShadowDraws: a?.maxShadowDraws ?? 60 };
}

/** Audit one frame of the main view (see the file header). Debug only: allocates, renders once more. */
export function auditFrame(ctx: GameContext): AuditReport {
  const t0 = performance.now();
  const engine = ctx.engine;
  const renderer = engine.renderer;
  const draws: Draw[] = [];
  const ownerCache = new Map<THREE.Object3D, string>();
  const untaggedTop = new Map<string, { top: THREE.Object3D | null; draws: number; tris: number }>();
  withDrawHook(
    renderer,
    (pass, geometry, material, object, tris) => {
      let owner = ownerCache.get(object);
      if (owner === undefined) {
        owner = drawOwnerOf(object);
        ownerCache.set(object, owner);
        if (lastTop && !untaggedTop.has(owner)) untaggedTop.set(owner, { top: lastTop, draws: 0, tris: 0 });
      }
      const o = object as THREE.InstancedMesh & { isBatchedMesh?: boolean; _instanceInfo?: unknown[] };
      const instanced = o.isInstancedMesh === true || o.isBatchedMesh === true;
      const instances = o.isInstancedMesh ? o.count : o.isBatchedMesh ? (o._instanceInfo?.length ?? 0) : 1;
      draws.push({ owner, pass, geometry, material, object, tris, instanced, instances });
      const u = untaggedTop.get(owner);
      if (u) {
        u.draws++;
        u.tris += tris;
      }
    },
    () => {
      const after = engine.afterRender; // the ?xray overlay is not part of the frame
      engine.afterRender = null;
      try {
        engine.render(0);
      } finally {
        engine.afterRender = after;
      }
    },
  );
  const info = renderer.info;
  const B = budgets();
  const cfg = auditCfg();
  const props = renderer.properties;

  // per owner
  type Acc = AuditOwner & { mats: Set<THREE.Material>; geos: Set<THREE.BufferGeometry>; progs: Set<unknown>; kindMap: Map<string, number> };
  const by = new Map<string, Acc>();
  let mainDraws = 0;
  let shadowDraws = 0;
  for (const d of draws) {
    let a = by.get(d.owner);
    if (!a) by.set(d.owner, (a = { owner: d.owner, draws: 0, tris: 0, shadowDraws: 0, shadowTris: 0, programs: 0, materials: 0, geometries: 0, instancedDraws: 0, instances: 0, budget: B[d.owner] ?? 0, kinds: [], mats: new Set(), geos: new Set(), progs: new Set(), kindMap: new Map() }));
    if (d.pass === 'shadow') {
      a.shadowDraws++;
      a.shadowTris += d.tris;
      shadowDraws++;
      continue;
    }
    mainDraws++;
    a.draws++;
    a.tris += d.tris;
    a.mats.add(d.material);
    a.geos.add(d.geometry);
    const kind = pathOf(d.object).replace(/\d+/g, '#');
    a.kindMap.set(kind, (a.kindMap.get(kind) ?? 0) + 1);
    if (d.instanced) {
      a.instancedDraws++;
      a.instances += d.instances;
    }
  }
  for (const a of by.values()) {
    for (const m of a.mats) {
      const p = props.get(m) as { currentProgram?: unknown };
      if (p?.currentProgram) a.progs.add(p.currentProgram);
      for (const v of materialVariantsOf(m)) {
        const pv = props.get(v) as { currentProgram?: unknown };
        if (pv?.currentProgram) a.progs.add(pv.currentProgram);
      }
    }
    a.programs = a.progs.size;
    a.materials = a.mats.size;
    a.geometries = a.geos.size;
    a.kinds = [...a.kindMap].sort((x, y) => y[1] - x[1]).slice(0, 8);
  }
  const byOwner: AuditOwner[] = [...by.values()]
    .map(({ mats: _m, geos: _g, progs: _p, kindMap: _k, ...o }) => o)
    .sort((x, y) => y.draws - x.draws || y.tris - x.tris || y.shadowDraws - x.shadowDraws);

  const flags: AuditFlag[] = [];
  // instance me: (geometry, material) drawn ≥ instanceMin times as separate (non-instanced) meshes, main pass
  const pairs = new Map<string, Draw[]>();
  // merge me: (owner, material) drawn ≥ mergeMin times with many different small geometries
  const perMat = new Map<string, Draw[]>();
  for (const d of draws) {
    if (d.pass !== 'main' || d.instanced) continue;
    const k = `${d.geometry.id}:${d.material.id}`;
    let l = pairs.get(k);
    if (!l) pairs.set(k, (l = []));
    l.push(d);
    const km = `${d.owner}|${d.material.id}`;
    let lm = perMat.get(km);
    if (!lm) perMat.set(km, (lm = []));
    lm.push(d);
  }
  const ownersOf = (l: Draw[]) => {
    const c = new Map<string, number>();
    for (const d of l) c.set(d.owner, (c.get(d.owner) ?? 0) + 1);
    return [...c].sort((a, b) => b[1] - a[1]).map(([o, n]) => (c.size > 1 ? `${o} ×${n}` : o)).join(', ');
  };
  const sample = (l: Draw[]) => [...new Set(l.map((d) => pathOf(d.object)))].slice(0, 8);
  for (const l of pairs.values()) {
    if (l.length < cfg.instanceMin) continue;
    flags.push({ kind: 'instance', owner: ownersOf(l), count: l.length, text: `instance me: ${l.length} meshes draw ${geometryLabel(l[0].geometry)} with ${materialLabel(l[0].material)} → one InstancedMesh (core/InstancedPool.ts)`, objects: sample(l) });
  }
  for (const l of perMat.values()) {
    if (l.length < cfg.mergeMin) continue;
    const geos = new Set(l.map((d) => d.geometry));
    if (geos.size < 6) continue; // mostly the same geometry: the instance flag covers it
    let small = 0;
    for (const d of l) if (d.tris < 2000) small++;
    if (small < l.length * 0.6) continue;
    flags.push({ kind: 'merge', owner: l[0].owner, count: l.length, text: `merge me: ${l.length} draws of ${materialLabel(l[0].material)} over ${geos.size} small geometries (≤ 2k tris) → merge them per chunk / per LOD`, objects: sample(l) });
  }
  // share me: identical material params, ≥ 2 materials (main pass)
  const sigs = new Map<string, { mats: Set<THREE.Material>; draws: Draw[] }>();
  const seenMat = new Set<THREE.Material>();
  for (const d of draws) {
    if (d.pass !== 'main') continue;
    let e: { mats: Set<THREE.Material>; draws: Draw[] } | undefined;
    if (!seenMat.has(d.material)) {
      seenMat.add(d.material);
      const s = materialSignature(d.material);
      if (s === null) continue;
      e = sigs.get(s);
      if (!e) sigs.set(s, (e = { mats: new Set(), draws: [] }));
      e.mats.add(d.material);
    }
    if (e) e.draws.push(d);
  }
  for (const e of sigs.values()) {
    if (e.mats.size < 2) continue;
    const m = e.mats.values().next().value as THREE.Material;
    flags.push({ kind: 'share', owner: ownersOf(e.draws), count: e.mats.size, text: `share me: ${e.mats.size} separate ${materialLabel(m)} with identical params → sharedMaterial() (core/materials.ts)` });
  }
  // too many casters
  if (shadowDraws > cfg.maxShadowDraws) {
    const top = byOwner.filter((o) => o.shadowDraws > 0).sort((a, b) => b.shadowDraws - a.shadowDraws).slice(0, 5);
    flags.push({ kind: 'casters', owner: top.map((o) => o.owner).join(', '), count: shadowDraws, text: `too many casters: ${shadowDraws} shadow-pass draws (target ≤ ${cfg.maxShadowDraws}): ${top.map((o) => `${o.owner} ${o.shadowDraws}`).join(' · ')} → castShadow only near the player / on big things, instance the rest` });
  }
  // per-owner budgets
  for (const o of byOwner) {
    if (o.budget > 0 && o.draws > o.budget) flags.push({ kind: 'budget', owner: o.owner, count: o.draws, text: `over budget: ${o.owner} ${o.draws} main draws (target ≤ ${o.budget} at medium)` });
  }
  const untagged: AuditUntagged[] = [...untaggedTop.values()]
    .filter((u) => u.top)
    .map((u) => ({ name: u.top!.name, type: u.top!.type, draws: u.draws, tris: u.tris }))
    .sort((a, b) => b.draws - a.draws);
  if (untagged.length) flags.push({ kind: 'untagged', owner: 'untagged', count: untagged.length, text: `untagged: ${untagged.length} top-level object(s) without an owner (${untagged.slice(0, 4).map((u) => u.name || u.type).join(', ')}): set userData.owner = '<feature>' where they are added` });
  const order: Record<AuditFlagKind, number> = { budget: 0, casters: 1, instance: 2, merge: 3, share: 4, untagged: 5 };
  flags.sort((a, b) => order[a.kind] - order[b.kind] || b.count - a.count);

  const cam = engine.camera.getWorldPosition(new THREE.Vector3());
  const off = ctx.origin.offset;
  const q = ctx.quality;
  return {
    at: new Date().toISOString(),
    quality: String(q.level),
    mobile: !!q.isMobile,
    camera: { x: Math.round(cam.x + off.x), y: Math.round(cam.y), z: Math.round(cam.z + off.z) },
    calls: info.render.calls,
    tris: info.render.triangles,
    mainDraws,
    shadowDraws,
    programs: (info as { programs?: unknown[] | null }).programs?.length ?? 0,
    byOwner,
    flags: flags.slice(0, 60),
    untagged,
    ms: Math.round((performance.now() - t0) * 10) / 10,
  };
}

const k = (n: number) => (n >= 10000 ? `${Math.round(n / 1000)}k` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));

/** One owner in detail (the `draws <owner>` command): numbers, what draws, its flags. */
export function auditOwnerText(r: AuditReport, owner: string): string {
  const o = r.byOwner.find((x) => x.owner === owner) ?? r.byOwner.find((x) => x.owner.includes(owner));
  if (!o) return `no draws by "${owner}" in this frame (owners: ${r.byOwner.slice(0, 12).map((x) => x.owner).join(', ')}…)`;
  const lines = [
    `${o.owner}: ${o.draws} main draws${o.budget ? ` (target ≤ ${o.budget})` : ''} · ${k(o.tris)} tris · ${o.shadowDraws} shadow draws (${k(o.shadowTris)} tris) · ${o.programs} programs · ${o.materials} materials · ${o.geometries} geometries${o.instancedDraws ? ` · ${o.instancedDraws} instanced draws (${k(o.instances)} instances)` : ''}`,
    'what draws (main pass, numbers folded to #):',
    ...o.kinds.map(([p, n]) => `  ${String(n).padStart(4)} × ${p}`),
  ];
  const fl = r.flags.filter((f) => f.owner.split(', ').some((x) => x.replace(/ ×\d+$/, '') === o.owner));
  if (fl.length) lines.push('flags:', ...fl.map((f) => `  [${f.kind}] ${f.text}${f.objects?.length ? ` (e.g. ${f.objects.slice(0, 3).join(' · ')})` : ''}`));
  return lines.join('\n');
}

/** The report as text lines (the `draws` command, the ?debug "Draws" section). */
export function auditText(r: AuditReport, top = 30, sortBy: 'draws' | 'tris' = 'draws'): string {
  const rows = [...r.byOwner].sort((a, b) => (sortBy === 'tris' ? b.tris - a.tris : b.draws - a.draws || b.tris - a.tris)).slice(0, top);
  const lines = [
    `draws ${r.mainDraws} main + ${r.shadowDraws} shadow = ${r.calls} calls · ${k(r.tris)} tris · ${r.programs} programs · q ${r.quality}${r.mobile ? ' (mobile)' : ''} · cam ${r.camera.x} ${r.camera.y} ${r.camera.z} · audit ${r.ms} ms`,
    `owner                    draws   tris  shadow  progs mats geos  inst`,
    ...rows.map((o) => `${o.owner.padEnd(24).slice(0, 24)} ${String(o.draws).padStart(5)}${o.budget > 0 && o.draws > o.budget ? '!' : ' '}${k(o.tris).padStart(6)} ${String(o.shadowDraws).padStart(6)} ${String(o.programs).padStart(6)} ${String(o.materials).padStart(4)} ${String(o.geometries).padStart(4)} ${o.instancedDraws ? `${o.instancedDraws}/${k(o.instances)}` : ''}`),
  ];
  if (r.byOwner.length > rows.length) lines.push(`… ${r.byOwner.length - rows.length} more owners`);
  lines.push('', r.flags.length ? `flags (${r.flags.length}):` : 'flags: none');
  for (const f of r.flags) lines.push(`  [${f.kind}] ${f.owner}: ${f.text}${f.objects?.length ? `\n      e.g. ${f.objects.slice(0, 4).join(' · ')}` : ''}`);
  return lines.join('\n');
}
