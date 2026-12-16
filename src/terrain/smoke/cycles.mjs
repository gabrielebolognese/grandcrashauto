#!/usr/bin/env node
/**
 * T3 · boot-order check: import cycles that crash the game WHILE IT LOADS (a TDZ ReferenceError at import time), which
 * `tsc` cannot see. The dev server stopped at the loading screen (0 %) until v356: models/recipe.ts read every
 * builder's `default` at import time, the builders imported recipe.ts (a cycle), and a feature importing a builder
 * directly (B03 biome-forest → builders/lookout from v325, features load alphabetically) entered the cycle there, so
 * that builder was still evaluating when recipe.ts ran. This replay says v324 OK, v325–v355 crash, v356 OK.
 *
 * Dev vs build: the dev server (the :5999 preview) runs native ES modules, where such a read THROWS. `vite build`
 * (smoke.mjs, perf, Netlify) minifies every top-level let/const/class into `var`, so there the same read returns
 * `undefined` silently (a builder missing, a NaN, or a TypeError further on): a smoke run cannot see this class of
 * bug. This check models the native (dev) semantics.
 *
 * How: every module under src/ is transformed like the build does (oxc: TS → JS, type-only imports elided) and parsed;
 * its imports are listed in evaluation order (eager `import.meta.glob` members first, sorted: Vite prepends them).
 * Then the ES-module evaluation is replayed from each entry (src/main.ts, its dynamic imports, and every
 * `new Worker(new URL('./x.ts', import.meta.url))`). When a module's body runs while a module it imports is still on
 * the evaluation stack, the bindings it imports from it that are not hoisted functions are uninitialised: reading one
 * during evaluation (top-level code, class static parts, IIFEs, array-method callbacks, and functions called from
 * there, followed across modules) throws → BOOT CRASH (exit 1).
 * The replay then runs once per cycle member as if that member were the first one of its cycle reached ("a new import
 * enters the cycle there"): hits are LATENT (exit 0). Fix: never read a cycle partner's exports at module top level
 * (fill registries lazily), move shared constants to a leaf module.
 *
 *   node src/terrain/smoke/cycles.mjs              boot crashes + latent hazards
 *   node src/terrain/smoke/cycles.mjs --cycles     + every import cycle (strongly connected component, > 1 module)
 *   node src/terrain/smoke/cycles.mjs --root DIR   check another checkout (e.g. `git archive <rev> src | tar -x -C DIR`)
 *   node src/terrain/smoke/cycles.mjs --trace src/x.ts   the import chain through which main first loads src/x.ts
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { transformSync } from 'rolldown/experimental';
import { parseAst } from 'rolldown/parseAst';

const argv = process.argv.slice(2);
const opt = (k) => {
  const i = argv.indexOf(k);
  return i >= 0 ? argv[i + 1] : undefined;
};
const ROOT = path.resolve(opt('--root') ?? path.join(path.dirname(fileURLToPath(import.meta.url)), '../../..'));
const SRC = path.join(ROOT, 'src');
const SHOW_CYCLES = argv.includes('--cycles');
const TRACE = opt('--trace'); // print the load order that first reaches this module (path relative to the root)
const rel = (f) => path.relative(ROOT, f).split(path.sep).join('/');

// ---------------------------------------------------------------------------------------------------------- files
const EXTS = ['.ts', '.tsx', '.mts', '.js', '.mjs'];
const all = [];
(function walk(d) {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, e.name);
    if (e.isDirectory()) walk(p);
    else if (EXTS.includes(path.extname(e.name)) && !e.name.endsWith('.d.ts')) all.push(p);
  }
})(SRC);
const fileSet = new Set(all);

function resolveSpec(from, spec) {
  if (!spec.startsWith('.') && !spec.startsWith('/')) return null; // bare: three, rapier…
  if (spec.includes('?')) return null; // ?raw / ?url / ?worker
  const base = path.resolve(path.dirname(from), spec);
  if (fileSet.has(base)) return base;
  for (const e of EXTS) if (fileSet.has(base + e)) return base + e;
  for (const e of EXTS) if (fileSet.has(path.join(base, 'index' + e))) return path.join(base, 'index' + e);
  return null; // css, json, glsl…
}

function globToRe(pattern) {
  let s = '';
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === '*' && pattern[i + 1] === '*') {
      s += '.*';
      i++;
      if (pattern[i + 1] === '/') i++;
    } else if (c === '*') s += '[^/]*';
    else if ('.+?^${}()|[]\\'.includes(c)) s += '\\' + c;
    else s += c;
  }
  return new RegExp('^' + s + '$');
}
function globFiles(from, patterns) {
  const inc = [];
  const exc = [];
  for (const p of patterns) (p.startsWith('!') ? exc : inc).push(globToRe(path.resolve(path.dirname(from), p.replace(/^!/, '')).split(path.sep).join('/')));
  return all
    .filter((f) => f !== from)
    .filter((f) => {
      const n = f.split(path.sep).join('/');
      return inc.some((r) => r.test(n)) && !exc.some((r) => r.test(n));
    })
    .sort(); // Vite: `.filter((file) => file !== id).sort()`, imports prepended
}

// --------------------------------------------------------------------------------------------------------- parse
const ARRAY_CB = new Set(['forEach', 'map', 'filter', 'reduce', 'reduceRight', 'some', 'every', 'find', 'findIndex', 'findLast', 'findLastIndex', 'flatMap', 'sort', 'toSorted', 'from']);
const isFn = (n) => n && (n.type === 'ArrowFunctionExpression' || n.type === 'FunctionExpression' || n.type === 'FunctionDeclaration');

function patternNames(p, out) {
  if (!p) return out;
  if (p.type === 'Identifier') out.push(p.name);
  else if (p.type === 'ObjectPattern') for (const q of p.properties) patternNames(q.type === 'RestElement' ? q.argument : q.value, out);
  else if (p.type === 'ArrayPattern') for (const q of p.elements) patternNames(q, out);
  else if (p.type === 'RestElement') patternNames(p.argument, out);
  else if (p.type === 'AssignmentPattern') patternNames(p.left, out);
  return out;
}

/** Names declared directly in a function body / block (var, let, const, function, class) + params: they shadow. */
function declaredIn(fn) {
  const s = new Set();
  for (const p of fn.params ?? []) for (const n of patternNames(p, [])) s.add(n);
  const body = fn.body?.type === 'BlockStatement' ? fn.body.body : [];
  for (const st of body) {
    if (st.type === 'VariableDeclaration') for (const d of st.declarations) for (const n of patternNames(d.id, [])) s.add(n);
    else if ((st.type === 'FunctionDeclaration' || st.type === 'ClassDeclaration') && st.id) s.add(st.id.name);
  }
  return s;
}

/**
 * Identifier reads that run when `node` is evaluated (functions are not entered unless invoked right there: IIFEs and
 * array-method callbacks). Ref = { name, called, newed, prop } (prop: `name.prop` static member, for namespaces).
 */
function collectRefs(node, out, shadow, globVars) {
  const visit = (n, sh) => {
    if (!n || typeof n !== 'object') return;
    if (Array.isArray(n)) {
      for (const x of n) visit(x, sh);
      return;
    }
    switch (n.type) {
      case 'Identifier':
        if (!sh.has(n.name)) out.push({ name: n.name, called: false, newed: false, prop: null, keysOnly: false });
        return;
      case 'FunctionDeclaration':
      case 'FunctionExpression':
      case 'ArrowFunctionExpression':
      case 'ClassMethod':
        return; // not run here
      case 'MemberExpression': {
        if (n.object.type === 'Identifier' && !sh.has(n.object.name)) {
          out.push({ name: n.object.name, called: false, newed: false, prop: n.computed ? null : n.property.name, keysOnly: false });
          if (n.computed) visit(n.property, sh);
          return;
        }
        visit(n.object, sh);
        if (n.computed) visit(n.property, sh);
        return;
      }
      case 'CallExpression':
      case 'NewExpression': {
        const c = n.callee;
        if (isFn(c)) {
          // IIFE: its body runs now
          visitFnBody(c, sh);
        } else if (c.type === 'Identifier') {
          if (!sh.has(c.name)) out.push({ name: c.name, called: n.type === 'CallExpression', newed: n.type === 'NewExpression', prop: null, keysOnly: false });
        } else if (c.type === 'MemberExpression' && c.object.type === 'Identifier' && c.object.name === 'Object' && !c.computed && c.property.name === 'keys' && n.arguments[0]?.type === 'Identifier' && globVars.has(n.arguments[0].name)) {
          out.push({ name: n.arguments[0].name, called: false, newed: false, prop: null, keysOnly: true });
          return;
        } else if (c.type === 'MemberExpression' && c.object.type === 'Identifier' && !c.computed && !sh.has(c.object.name)) {
          // ns.fn() / obj.method(): record the object read + the static member call
          out.push({ name: c.object.name, called: true, newed: n.type === 'NewExpression', prop: c.property.name, keysOnly: false });
        } else visit(c, sh);
        const arrayish = c.type === 'MemberExpression' && !c.computed && ARRAY_CB.has(c.property.name);
        for (const a of n.arguments) {
          if (isFn(a)) {
            if (arrayish) visitFnBody(a, sh);
          } else visit(a, sh);
        }
        return;
      }
      case 'Property':
        if (n.computed) visit(n.key, sh);
        if (!isFn(n.value)) visit(n.value, sh);
        return;
      case 'ClassDeclaration':
      case 'ClassExpression':
        visit(n.superClass, sh);
        for (const m of n.body.body) {
          if (m.computed) visit(m.key, sh);
          if (m.type === 'StaticBlock') visit(m.body, sh);
          else if (m.type === 'PropertyDefinition' && m.static) visit(m.value, sh);
        }
        return;
      case 'VariableDeclarator':
        visit(n.init, sh); // the pattern binds, it does not read
        return;
      case 'LabeledStatement':
        visit(n.body, sh);
        return;
      case 'BreakStatement':
      case 'ContinueStatement':
        return;
      case 'MetaProperty':
        return;
      default:
        for (const k in n) {
          if (k === 'type' || k === 'start' || k === 'end' || k === 'loc' || k === 'range') continue;
          const v = n[k];
          if (v && typeof v === 'object') visit(v, sh);
        }
    }
  };
  const visitFnBody = (fn, sh) => {
    const inner = new Set(sh);
    for (const d of declaredIn(fn)) inner.add(d);
    for (const p of fn.params) if (p.type === 'AssignmentPattern') visit(p.right, inner);
    visit(fn.body, inner);
  };
  visit(node, shadow);
  return out;
}

const mods = new Map();
function mod(file) {
  let m = mods.get(file);
  if (m) return m;
  m = parseModule(file);
  mods.set(file, m);
  return m;
}

function parseModule(file) {
  const m = {
    file,
    deps: [], // evaluation order
    imports: new Map(), // local → { from, imported } (imported '*' = namespace)
    exports: new Map(), // exported → { kind: 'fn' | 'tdz' | 'var' | 'local', local?, from?, imported? }
    stars: [], // export * from
    locals: new Map(), // top-level local → 'fn' | 'tdz' | 'var'
    fnNodes: new Map(), // local → function node (declarations + const f = () => …)
    classNodes: new Map(),
    globVars: new Map(), // local var = import.meta.glob(…) → { files, named }
    early: null, // refs read while the body runs
    dynamic: [], // import('./x') targets
    workers: [], // new Worker(new URL('./x', import.meta.url))
    err: null,
  };
  let code;
  try {
    const src = fs.readFileSync(file, 'utf8');
    const lang = file.endsWith('.tsx') ? 'tsx' : file.endsWith('.ts') || file.endsWith('.mts') ? 'ts' : 'js';
    code = lang === 'js' ? src : transformSync(file, src, { lang }).code;
  } catch (e) {
    m.err = String(e?.message ?? e);
    m.early = [];
    return m;
  }
  let ast;
  try {
    ast = parseAst(code);
  } catch (e) {
    m.err = String(e?.message ?? e);
    m.early = [];
    return m;
  }
  const globDeps = [];
  const staticDeps = [];
  const addDep = (list, f) => {
    if (f && !list.includes(f)) list.push(f);
  };
  // globs, dynamic imports, workers: anywhere in the file
  const scan = (n) => {
    if (!n || typeof n !== 'object') return;
    if (Array.isArray(n)) return n.forEach(scan);
    if (n.type === 'CallExpression' && n.callee.type === 'MemberExpression' && n.callee.object.type === 'MetaProperty' && !n.callee.computed && n.callee.property.name === 'glob') {
      const a0 = n.arguments[0];
      const pats = a0?.type === 'Literal' ? [a0.value] : a0?.type === 'ArrayExpression' ? a0.elements.filter((e) => e?.type === 'Literal').map((e) => e.value) : [];
      const o = n.arguments[1];
      const prop = (k) => o?.type === 'ObjectExpression' && o.properties.find((p) => p.key && (p.key.name === k || p.key.value === k))?.value;
      const eager = prop('eager')?.value === true;
      const named = prop('import')?.value;
      n.__glob = { files: globFiles(file, pats), eager, named: typeof named === 'string' ? named : null };
      if (eager) for (const f of n.__glob.files) addDep(globDeps, f);
    }
    if (n.type === 'ImportExpression' && n.source.type === 'Literal') {
      const f = resolveSpec(file, n.source.value);
      if (f) m.dynamic.push(f);
    }
    if (n.type === 'NewExpression' && n.callee.type === 'Identifier' && /Worker$/.test(n.callee.name)) {
      const u = n.arguments[0];
      if (u?.type === 'NewExpression' && u.callee.name === 'URL' && u.arguments[0]?.type === 'Literal') {
        const f = resolveSpec(file, u.arguments[0].value);
        if (f) m.workers.push(f);
      }
    }
    for (const k in n) if (k !== 'type' && n[k] && typeof n[k] === 'object') scan(n[k]);
  };
  scan(ast);

  const declare = (st) => {
    if (st.type === 'FunctionDeclaration' && st.id) {
      m.locals.set(st.id.name, 'fn');
      m.fnNodes.set(st.id.name, st);
      return [st.id.name];
    }
    if (st.type === 'ClassDeclaration' && st.id) {
      m.locals.set(st.id.name, 'tdz');
      m.classNodes.set(st.id.name, st);
      return [st.id.name];
    }
    if (st.type === 'VariableDeclaration') {
      const names = [];
      for (const d of st.declarations) {
        for (const nm of patternNames(d.id, [])) {
          m.locals.set(nm, st.kind === 'var' ? 'var' : 'tdz');
          names.push(nm);
        }
        if (d.id.type === 'Identifier' && isFn(d.init)) m.fnNodes.set(d.id.name, d.init);
        if (d.id.type === 'Identifier' && d.init?.type === 'ClassExpression') m.classNodes.set(d.id.name, d.init);
        if (d.id.type === 'Identifier' && d.init?.__glob?.eager) m.globVars.set(d.id.name, d.init.__glob);
      }
      return names;
    }
    return [];
  };
  for (const st of ast.body) {
    if (st.type === 'ImportDeclaration') {
      const f = resolveSpec(file, st.source.value);
      if (!f) continue;
      addDep(staticDeps, f);
      for (const s of st.specifiers) {
        if (s.type === 'ImportSpecifier') m.imports.set(s.local.name, { from: f, imported: s.imported.name ?? s.imported.value });
        else if (s.type === 'ImportDefaultSpecifier') m.imports.set(s.local.name, { from: f, imported: 'default' });
        else if (s.type === 'ImportNamespaceSpecifier') m.imports.set(s.local.name, { from: f, imported: '*' });
      }
    } else if (st.type === 'ExportNamedDeclaration') {
      if (st.source) {
        const f = resolveSpec(file, st.source.value);
        if (!f) continue;
        addDep(staticDeps, f);
        for (const s of st.specifiers) m.exports.set(s.exported.name ?? s.exported.value, { kind: 'reexport', from: f, imported: s.local.name ?? s.local.value });
      } else if (st.declaration) {
        for (const nm of declare(st.declaration)) m.exports.set(nm, { kind: 'local', local: nm });
      } else {
        for (const s of st.specifiers) m.exports.set(s.exported.name ?? s.exported.value, { kind: 'local', local: s.local.name ?? s.local.value });
      }
    } else if (st.type === 'ExportAllDeclaration') {
      const f = resolveSpec(file, st.source.value);
      if (!f) continue;
      addDep(staticDeps, f);
      if (st.exported) m.exports.set(st.exported.name ?? st.exported.value, { kind: 'reexport', from: f, imported: '*' });
      else m.stars.push(f);
    } else if (st.type === 'ExportDefaultDeclaration') {
      const d = st.declaration;
      if (d.type === 'FunctionDeclaration') {
        const nm = d.id?.name ?? '*default*';
        m.locals.set(nm, 'fn');
        m.fnNodes.set(nm, d);
        m.exports.set('default', { kind: 'local', local: nm });
      } else if (d.type === 'ClassDeclaration' && d.id) {
        declare(d);
        m.exports.set('default', { kind: 'local', local: d.id.name });
      } else if (d.type === 'Identifier') {
        m.exports.set('default', { kind: 'local', local: d.name });
      } else {
        m.locals.set('*default*', 'tdz');
        m.exports.set('default', { kind: 'local', local: '*default*' });
      }
    } else declare(st);
  }
  m.deps = [...globDeps, ...staticDeps.filter((f) => !globDeps.includes(f))];
  m.ast = ast;
  return m;
}

/** Refs read while module `m`'s body runs (lazy, cached). */
function earlyRefs(m) {
  if (m.early) return m.early;
  const out = [];
  const gv = new Set(m.globVars.keys());
  for (const st of m.ast.body) {
    if (st.type === 'ImportDeclaration' || st.type === 'ExportAllDeclaration') continue;
    if (st.type === 'ExportNamedDeclaration') {
      if (st.source || !st.declaration) continue;
      collectRefs(st.declaration, out, new Set(), gv);
    } else if (st.type === 'ExportDefaultDeclaration') {
      if (st.declaration.type !== 'FunctionDeclaration') collectRefs(st.declaration, out, new Set(), gv);
    } else collectRefs(st, out, new Set(), gv);
  }
  m.early = out;
  return out;
}

const fnRefCache = new Map();
function fnRefs(m, node) {
  let r = fnRefCache.get(node);
  if (r) return r;
  r = [];
  const sh = declaredIn(node);
  for (const p of node.params) if (p.type === 'AssignmentPattern') collectRefs(p.right, r, sh, new Set(m.globVars.keys()));
  collectRefs(node.body, r, sh, new Set(m.globVars.keys()));
  fnRefCache.set(node, r);
  return r;
}
function ctorRefs(m, cls) {
  let r = fnRefCache.get(cls);
  if (r) return r;
  r = [];
  for (const el of cls.body.body) {
    if (el.type === 'PropertyDefinition' && !el.static) collectRefs(el.value, r, new Set(), new Set());
    if (el.type === 'MethodDefinition' && el.kind === 'constructor') r.push(...fnRefs(m, el.value));
  }
  fnRefCache.set(cls, r);
  return r;
}

/** Export `name` of module `file` → the module + local that hold it (follows re-exports and `export *`). */
function resolveExport(file, name, seen = new Set()) {
  const key = file + '#' + name;
  if (seen.has(key)) return null;
  seen.add(key);
  const m = mod(file);
  if (name === '*') return { m, local: '*', kind: 'ns' };
  const e = m.exports.get(name);
  if (e) {
    if (e.kind === 'reexport') return e.imported === '*' ? { m: mod(e.from), local: '*', kind: 'ns' } : resolveExport(e.from, e.imported, seen);
    const imp = m.imports.get(e.local);
    if (imp) return imp.imported === '*' ? { m: mod(imp.from), local: '*', kind: 'ns' } : resolveExport(imp.from, imp.imported, seen);
    return { m, local: e.local, kind: m.locals.get(e.local) ?? 'tdz' };
  }
  if (name !== 'default') for (const s of m.stars) {
    const r = resolveExport(s, name, seen);
    if (r) return r;
  }
  return null;
}

// -------------------------------------------------------------------------------------------------------- replay
/**
 * Replays an evaluation from `roots` (in order, shared module state). `onHazard(h)` gets every read of an
 * uninitialised binding: { reader, readerChain, target, name, kind }.
 */
function replay(roots, onHazard) {
  const state = new Map(); // file → 1 evaluating, 2 done
  const stack = [];
  const notReady = (f) => state.get(f) === 1;

  const check = (runner) => {
    const visited = new Set();
    const onHazard0 = onHazard;
    onHazard = (h) => onHazard0({ ...h, stack: stack.slice() });
    const follow = (m, refs, chain) => {
      for (const r of refs) {
        const where = m.file;
        // own top-level binding (only matters for modules other than the one running: a function of a module still
        // evaluating reads its consts before they exist)
        if (!m.imports.has(r.name)) {
          const kind = m.locals.get(r.name);
          if (!kind) continue; // global / shadowed / unknown
          if (m.globVars.has(r.name) && !r.keysOnly) {
            for (const g of m.globVars.get(r.name).files) {
              if (!notReady(g)) continue;
              const d = resolveExport(g, 'default');
              if (d && d.kind !== 'fn') onHazard({ runner, chain, reader: where, target: g, name: `${r.name}[…].default`, kind: d.kind });
            }
          }
          if (m.file !== runner && notReady(m.file) && kind !== 'fn') onHazard({ runner, chain, reader: where, target: m.file, name: r.name, kind });
          if (r.called && m.fnNodes.has(r.name)) {
            const key = m.file + '#' + r.name;
            if (!visited.has(key)) {
              visited.add(key);
              follow(m, fnRefs(m, m.fnNodes.get(r.name)), [...chain, `${rel(m.file)}:${r.name}()`]);
            }
          } else if (r.newed && m.classNodes.has(r.name)) {
            const key = m.file + '#new ' + r.name;
            if (!visited.has(key)) {
              visited.add(key);
              follow(m, ctorRefs(m, m.classNodes.get(r.name)), [...chain, `new ${r.name}`]);
            }
          }
          continue;
        }
        const imp = m.imports.get(r.name);
        let t = imp.imported === '*' ? (r.prop ? resolveExport(imp.from, r.prop) : { m: mod(imp.from), local: '*', kind: 'ns' }) : resolveExport(imp.from, imp.imported);
        if (!t) continue;
        if (t.kind === 'ns' && r.prop && imp.imported !== '*') {
          // ns re-exported under a name: ns.prop
          const t2 = resolveExport(t.m.file, r.prop);
          if (t2) t = t2;
        }
        if (notReady(t.m.file) && t.kind !== 'fn') {
          onHazard({ runner, chain, reader: where, target: t.m.file, name: imp.imported === '*' ? `${r.name}.${r.prop ?? '*'}` : r.name, kind: t.kind });
          continue;
        }
        if (r.called && t.kind === 'fn') {
          const key = t.m.file + '#' + t.local;
          if (!visited.has(key)) {
            visited.add(key);
            const node = t.m.fnNodes.get(t.local);
            if (node) follow(t.m, fnRefs(t.m, node), [...chain, `${rel(t.m.file)}:${t.local}()`]);
          }
        } else if (r.newed && t.kind === 'tdz' && t.m.classNodes.has(t.local)) {
          const key = t.m.file + '#new ' + t.local;
          if (!visited.has(key)) {
            visited.add(key);
            follow(t.m, ctorRefs(t.m, t.m.classNodes.get(t.local)), [...chain, `new ${t.local}`]);
          }
        }
      }
    };
    const m = mod(runner);
    // eager globs with `import: 'x'` read the members' export while the object literal is built
    for (const g of m.globVars.values()) {
      if (!g.named) continue;
      for (const f of g.files) {
        if (!notReady(f)) continue;
        const d = resolveExport(f, g.named);
        if (d && d.kind !== 'fn') onHazard({ runner, chain: [], reader: runner, target: f, name: `glob import '${g.named}'`, kind: d.kind });
      }
    }
    follow(m, earlyRefs(m), []);
    onHazard = onHazard0;
  };

  const visit = (f) => {
    state.set(f, 1);
    stack.push(f);
    if (TRACE && rel(f) === TRACE && replay.tracing) console.log(`\n${TRACE} first loaded via:\n  ${stack.map(rel).join('\n  → ')}`);
    const m = mod(f);
    for (const d of m.deps) if (!state.has(d)) visit(d);
    check(f);
    state.set(f, 2);
    stack.pop();
  };
  for (const r of roots) if (!state.has(r)) visit(r);
  return state;
}

// --------------------------------------------------------------------------------------------------------- graph
for (const f of all) mod(f);
const graphErrors = [...mods.values()].filter((m) => m.err);

// entries: main + workers (own module graphs); main's dynamic imports run after main, in the same graph
const MAIN = path.join(SRC, 'main.ts');
const workers = new Set();
for (const m of mods.values()) for (const w of m.workers) workers.add(w);

// SCCs (Tarjan, iterative enough for ~1k modules with recursion)
let idx = 0;
const index = new Map();
const low = new Map();
const onSt = new Set();
const st = [];
const sccOf = new Map();
const sccs = [];
function strong(v) {
  index.set(v, idx);
  low.set(v, idx);
  idx++;
  st.push(v);
  onSt.add(v);
  for (const w of mod(v).deps) {
    if (!index.has(w)) {
      strong(w);
      low.set(v, Math.min(low.get(v), low.get(w)));
    } else if (onSt.has(w)) low.set(v, Math.min(low.get(v), index.get(w)));
  }
  if (low.get(v) === index.get(v)) {
    const c = [];
    let w;
    do {
      w = st.pop();
      onSt.delete(w);
      c.push(w);
      sccOf.set(w, sccs.length);
    } while (w !== v);
    sccs.push(c);
  }
}
for (const f of all) if (!index.has(f)) strong(f);
const cycles = sccs.filter((c) => c.length > 1 || mod(c[0]).deps.includes(c[0]));

// ---------------------------------------------------------------------------------------------------------- run
const fmt = (h) =>
  `${rel(h.reader)} reads ${h.name} (${h.kind === 'tdz' ? 'const/let/class' : h.kind === 'ns' ? 'namespace' : h.kind}) of ${rel(h.target)} while it is still evaluating` +
  (h.chain.length ? `\n      via ${rel(h.runner)} → ${h.chain.join(' → ')}` : '');

const crashes = new Map();
const entries = [{ name: 'main', roots: [MAIN] }];
for (const w of [...workers].sort()) entries.push({ name: `worker ${rel(w)}`, roots: [w] });
for (const e of entries) {
  if (!fileSet.has(e.roots[0])) continue;
  replay.tracing = e.name === 'main';
  const state = replay(e.roots, (h) => {
    const k = fmt(h);
    if (!crashes.has(k)) crashes.set(k, { entry: e.name, stack: h.stack });
  });
  if (e.name === 'main') {
    // dynamic imports load later, into the same module map
    const dyn = [];
    for (const f of state.keys()) for (const d of mod(f).dynamic) if (!state.has(d)) dyn.push(d);
    if (dyn.length)
      replay([MAIN, ...dyn], (h) => {
        const k = fmt(h);
        if (!crashes.has(k)) crashes.set(k, { entry: 'main (dynamic import)', stack: h.stack });
      });
  }
}

replay.tracing = false;
// latent: each cycle entered first at each of its members
const latent = new Map();
for (const c of cycles) {
  const set = new Set(c);
  for (const entry of c) {
    replay([entry], (h) => {
      if (!set.has(h.target)) return;
      const k = fmt(h);
      if (crashes.has(k)) return;
      const outside = [...mods.values()].filter((m) => !set.has(m.file) && m.deps.includes(entry)).map((m) => rel(m.file));
      if (!latent.has(k)) latent.set(k, { entry, outside });
    });
  }
}

if (graphErrors.length) {
  console.log(`\n${graphErrors.length} module(s) could not be parsed (skipped):`);
  for (const m of graphErrors) console.log(`  ${rel(m.file)}: ${m.err.split('\n')[0]}`);
}
if (SHOW_CYCLES) {
  console.log(`\n${cycles.length} import cycle(s):`);
  for (const c of cycles.sort((a, b) => b.length - a.length)) console.log(`  [${c.length}] ${c.map(rel).sort().join(', ')}`);
}
if (latent.size) {
  console.log(`\nLATENT (${latent.size}): would crash at boot if the cycle were first entered at that module:`);
  for (const [k, v] of latent) console.log(`  - ${k}\n      if ${rel(v.entry)} loads first${v.outside.length ? ` (imported from outside the cycle by ${v.outside.slice(0, 3).join(', ')}${v.outside.length > 3 ? '…' : ''})` : ''}`);
}
if (crashes.size) {
  console.log(`\nBOOT CRASH (${crashes.size}): ReferenceError while the game loads:`);
  for (const [k, e] of crashes) {
    console.log(`  - [${e.entry}] ${k}`);
    // the import chain that entered the cycle: from the first module of the target's cycle on the stack
    const c = sccOf.get(e.stack[e.stack.length - 1]);
    const i = Math.max(0, e.stack.findIndex((f) => sccOf.get(f) === c) - 2);
    console.log(`      load order: ${i > 0 ? '… → ' : ''}${e.stack.slice(i).map(rel).join(' → ')}`);
  }
  console.log('\nFix: read the cycle partner lazily (on first use), or move the shared constants into a leaf module.');
  process.exit(1);
}
console.log(`\nboot order OK: ${mods.size} modules, ${entries.length} entries (main + ${entries.length - 1} workers), ${cycles.length} cycles, ${latent.size} latent`);
