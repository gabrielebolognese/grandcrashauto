/**
 * Z02 · minimal source-map resolver for CDP profiles (no dependencies). The perf builds (GCA_SOURCEMAP=1) are minified
 * single bundles: a CPU / allocation profile says "index-abc.js:1:84512". This maps (url, line, column) back to
 * "src/fx/Fx.ts:123" with the original name when the map has one.
 *
 *   const r = makeResolver();            // caches one decoded map per script URL
 *   await r.load(url);                   // fetches url + '.map' (served next to the bundle by smoke's server)
 *   r.at(url, line0, col0)               // → { file, line, name } | null   (0-based in, 1-based line out)
 */

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const DEC = new Int8Array(128).fill(-1);
for (let i = 0; i < B64.length; i++) DEC[B64.charCodeAt(i)] = i;

/** Decode the "mappings" string into per-generated-line sorted segment arrays [genCol, src, srcLine, srcCol, name]. */
export function decode(mappings) {
  const lines = [];
  let line = [];
  let genCol = 0;
  let src = 0;
  let srcLine = 0;
  let srcCol = 0;
  let name = 0;
  let value = 0;
  let shift = 0;
  const fields = [];
  const flushField = () => {
    const neg = value & 1;
    const v = value >> 1;
    fields.push(neg ? -v : v);
    value = 0;
    shift = 0;
  };
  const flushSeg = () => {
    if (!fields.length) return;
    genCol += fields[0];
    if (fields.length >= 4) {
      src += fields[1];
      srcLine += fields[2];
      srcCol += fields[3];
      if (fields.length >= 5) name += fields[4];
      line.push([genCol, src, srcLine, srcCol, fields.length >= 5 ? name : -1]);
    }
    fields.length = 0;
  };
  for (let i = 0; i < mappings.length; i++) {
    const c = mappings.charCodeAt(i);
    if (c === 59 /* ; */) {
      flushSeg();
      lines.push(line);
      line = [];
      genCol = 0;
      continue;
    }
    if (c === 44 /* , */) {
      flushSeg();
      continue;
    }
    const d = DEC[c];
    if (d < 0) continue;
    value += (d & 31) << shift;
    if (d & 32) shift += 5;
    else flushField();
  }
  flushSeg();
  lines.push(line);
  return lines;
}

export function makeResolver() {
  const maps = new Map(); // url → { sources, names, lines } | null

  async function load(url) {
    if (!url || maps.has(url)) return;
    maps.set(url, null);
    try {
      const res = await fetch(url.split('?')[0] + '.map');
      if (!res.ok) return;
      const m = await res.json();
      maps.set(url, { sources: m.sources ?? [], names: m.names ?? [], lines: decode(m.mappings ?? '') });
    } catch {
      /* no map: keep the bundle position */
    }
  }

  function at(url, line0, col0) {
    const m = maps.get(url);
    if (!m) return null;
    const segs = m.lines[line0];
    if (!segs || !segs.length) return null;
    // last segment with genCol <= col0 (binary search)
    let lo = 0;
    let hi = segs.length - 1;
    let best = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (segs[mid][0] <= col0) {
        best = mid;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    if (best < 0) return null;
    const s = segs[best];
    // sources are relative to the temp build dir (../../…/gca/T1/src/x.ts): keep from node_modules/ or src/ on
    let file = String(m.sources[s[1]] ?? '?').replace(/\\/g, '/');
    const nm = file.lastIndexOf('node_modules/');
    const sr = file.lastIndexOf('/src/');
    if (nm >= 0) file = file.slice(nm);
    else if (sr >= 0) file = file.slice(sr + 1);
    else file = file.replace(/^(\.\.\/)+/, '');
    return { file, line: s[2] + 1, name: s[4] >= 0 ? m.names[s[4]] : '' };
  }

  return { load, at };
}

/** "src/fx/Fx.ts:123 update" (or the bundle position when there is no map). */
export function where(r, cf) {
  const hit = cf.url ? r.at(cf.url, cf.lineNumber, cf.columnNumber) : null;
  const fn = cf.functionName || hit?.name || '(anonymous)';
  if (hit) return `${fn} ${hit.file}:${hit.line}`;
  const u = String(cf.url || '').split('/').pop() || '(native)';
  return `${fn} ${u}:${(cf.lineNumber ?? -1) + 1}:${(cf.columnNumber ?? -1) + 1}`;
}
