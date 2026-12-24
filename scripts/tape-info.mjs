#!/usr/bin/env node
/**
 * FR-0031 · what is in a replay file (film.mjs --tape → <name>.replay): no browser, seconds.
 *
 *   node scripts/tape-info.mjs takes/crash.replay            head, totals, the biggest ticks, what kinds of things it holds
 *   node scripts/tape-info.mjs takes/crash.replay --json     the same as one JSON object (last line)
 *   node scripts/tape-info.mjs takes/crash.replay --tex      every texture · --mat every material · --owners objects per owner
 *
 * Format: src/features/scenetape/format.ts (records of JSON + binary; the file is gzipped unless the game saved it).
 */
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';

const args = process.argv.slice(2);
const file = args.find((a) => !a.startsWith('--'));
if (!file) {
  console.error('usage: node scripts/tape-info.mjs <file.replay> [--json] [--tex] [--mat] [--owners]');
  process.exit(1);
}
const flag = (n) => args.includes('--' + n);
let buf = readFileSync(file);
const disk = buf.length;
if (buf[0] === 0x1f && buf[1] === 0x8b) buf = gunzipSync(buf, { maxOutputLength: 8 * 2 ** 30 });
const pad8 = (n) => (n + 7) & ~7;
const MAGIC = 0x31505447;

let off = 0;
let head = null;
let end = null;
const ticks = [];
let cur = { i: 0, bytes: 0, records: 0 };
const count = { obj: 0, geo: 0, mat: 0, tex: 0, cell: 0, buf: 0, li: 0, str: 0 };
const kinds = {};
const owners = {};
const texs = [];
const mats = [];
const matTypes = {};
let hooked = 0;
const strs = new Map();
const scenes = [];
while (off + 16 <= buf.length) {
  if (buf.readUInt32LE(off) !== MAGIC) throw new Error(`bad record at byte ${off}: not a replay file, or it is damaged`);
  const kind = buf.readUInt32LE(off + 4), jn = buf.readUInt32LE(off + 8), bn = buf.readUInt32LE(off + 12);
  const j = JSON.parse(buf.toString('utf8', off + 16, off + 16 + jn));
  const size = 16 + pad8(jn) + pad8(bn);
  off += size;
  if (kind === 1) head = j;
  else if (kind === 3) end = j;
  else if (kind === 2) {
    cur.bytes += size;
    cur.records++;
    for (const [id, s] of j.str ?? []) strs.set(id, s);
    count.str += j.str?.length ?? 0;
    for (const d of j.obj ?? []) {
      count.obj++;
      kinds[d.k] = (kinds[d.k] ?? 0) + 1;
      owners[d.ow ?? '(no owner)'] = (owners[d.ow ?? '(no owner)'] ?? 0) + 1;
    }
    for (const d of j.geo ?? []) if (d.at) count.geo++;
    for (const d of j.mat ?? []) {
      if (!d.type) continue;
      count.mat++;
      matTypes[d.type] = (matTypes[d.type] ?? 0) + 1;
      if (d.sh) hooked++;
      mats.push({ id: d.id, type: d.type, name: typeof d.p?.name === 'string' ? d.p.name : '', hooked: !!d.sh, uniforms: Object.keys(d.u ?? d.sh?.x ?? {}).length });
    }
    for (const d of j.tex ?? []) {
      if (!d.p || d.off === -1) continue;
      count.tex++;
      texs.push({ id: d.id, kind: d.k, size: `${d.w}x${d.h}`, array: d.a, name: d.p.name ?? '', mapping: d.p.mapping, type: d.p.type, bytes: d.n });
    }
    count.cell += (j.cell ?? []).length;
    for (const d of j.buf ?? []) if (d.a) count.buf++;
    for (const d of j.li ?? []) if (d.k) count.li++;
    if (j.sc) scenes.push({ tick: j.i, env: j.sc.env, bg: j.sc.bg, fog: j.sc.fog?.l?.[0] ?? 0, exposure: j.sc.exp, bloom: j.sc.bloom?.l ?? null });
    if (j.e === 1) {
      cur.i = j.i;
      cur.cams = Object.keys(j.cams ?? {});
      ticks.push(cur);
      cur = { i: 0, bytes: 0, records: 0 };
    }
  }
}
const mb = (n) => (n / 1e6).toFixed(1) + ' MB';
const later = ticks.slice(1);
const avg = later.length ? later.reduce((n, t) => n + t.bytes, 0) / later.length : 0;
const out = {
  file, diskBytes: disk, rawBytes: buf.length, head: head ? { ...head, ground: head.ground ? { n: head.ground.n, step: head.ground.step, x0: head.ground.x0, z0: head.ground.z0 } : null } : null,
  ticks: ticks.length, seconds: head ? +(ticks.length * head.tickS).toFixed(3) : 0, firstTickBytes: ticks[0]?.bytes ?? 0, avgTickBytes: Math.round(avg),
  maxTick: later.reduce((m, t) => (t.bytes > (m?.bytes ?? 0) ? t : m), null), cameras: ['main', ...(ticks[0]?.cams ?? [])], count, kinds, materialTypes: matTypes, hooked,
  sceneChanges: scenes.length, notes: end?.notes ?? null, complete: !!end,
};
if (!flag('json')) {
  console.log(`${file}: ${mb(disk)} on disk, ${mb(buf.length)} raw${end ? '' : ' · NOT COMPLETE (no end record: the take was cut short)'}`);
  if (head) console.log(`recorded by game v${head.game} (build ${head.build || '?'}) at quality ${head.quality || '?'} · take ${JSON.stringify(head.take?.name ?? '?')}${head.take?.seed != null ? ` seed ${head.take.seed}` : ''}`);
  console.log(`${ticks.length} ticks of ${head ? (1 / head.tickS).toFixed(0) : '?'} per second = ${out.seconds} s · cameras: ${out.cameras.join(', ')}`);
  console.log(`first tick ${mb(out.firstTickBytes)} (the whole visible world) · then ${(avg / 1e3).toFixed(0)} kB per tick on average, the biggest ${out.maxTick ? `${(out.maxTick.bytes / 1e3).toFixed(0)} kB at tick ${out.maxTick.i}` : '-'}`);
  console.log(`objects ${count.obj} (${Object.entries(kinds).map(([k, v]) => `${k} ${v}`).join(', ')}) · geometries ${count.geo} · buffers ${count.buf} · materials ${count.mat} (${hooked} with a patched shader) · textures ${count.tex} · uniform values ${count.cell} · lights ${count.li}`);
  console.log(`materials by type: ${Object.entries(matTypes).map(([k, v]) => `${k} ${v}`).join(', ')}`);
  if (end?.notes && Object.keys(end.notes).length) console.log(`not in the tape: ${Object.entries(end.notes).map(([k, v]) => `${k}${v > 1 ? ` ×${v}` : ''}`).join(' · ')}`);
  if (flag('tex')) for (const t of texs) console.log(`  texture ${t.id}: ${t.kind} ${t.size} ${t.array} type ${t.type} mapping ${t.mapping} ${t.name}`);
  if (flag('mat')) for (const m of mats) console.log(`  material ${m.id}: ${m.type}${m.hooked ? ' (patched shader)' : ''} ${m.uniforms} uniforms ${m.name}`);
  if (flag('owners')) for (const [k, v] of Object.entries(owners).sort((a, b) => b[1] - a[1])) console.log(`  ${String(v).padStart(5)} objects: ${k}`);
  if (flag('scene')) for (const s of scenes) console.log('  scene', JSON.stringify(s));
}
console.log(JSON.stringify(flag('json') ? { ...out, textures: texs, materials: mats, owners, scenes } : { ok: !!head && !!end, ticks: out.ticks, seconds: out.seconds, rawBytes: out.rawBytes, diskBytes: disk }));
