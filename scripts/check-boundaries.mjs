// Runs the dependency-cruiser boundary rules and fails if they found a violation OR did not check every source file.
//
// 1. Coverage. If dependency-cruiser cannot parse TypeScript, or an exclude pattern is too broad, it reports
//    "no violations" for files it never looked at. So the set of .ts files under packages/*/src and apps/*/src on
//    disk must equal the set dependency-cruiser checked, and nothing else that could hold code may sit under src.
// 2. Uncheckable imports. Static analysis only sees imports whose specifier is a string literal.
//    import(('../x')), import('../' + x), template literals, require reached another way, or runtime loaders such
//    as process.getBuiltinModule produce no dependency edge, so no rule runs. Those forms are rejected outright.
// 3. Vitest loaders. vi.importActual('x'), vi.mock('x') and friends load (or replace) modules that
//    dependency-cruiser does not see. Their specifiers must be literals, and are resolved here and checked against
//    the same forbidden rules as real imports.
//
// This is a syntactic gate, not a sandbox: it closes the routes we know of, and review still matters.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { createRequire, isBuiltin } from 'node:module';
import { join, relative, resolve, sep } from 'node:path';
import ts from 'typescript';

const ROOTS = ['packages', 'apps'];
const toPosix = (p) => p.split(sep).join('/');

// ---------------------------------------------------------------------------------------------------------------
// Source files

// .ts is the only source type we scan and cruise. .json is allowed as data: it cannot import anything. Anything else
// under src (.mts, .cts, .tsx, .js, a symlink, a stray file) could be compiled or loaded without being checked, so
// it fails the gate instead.
const nonSourceEntries = [];

function tsFilesUnder(dir) {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...tsFilesUnder(path));
    else if (entry.isFile() && path.endsWith('.ts')) files.push(path);
    else if (entry.isFile() && path.endsWith('.json')) continue;
    else nonSourceEntries.push(toPosix(path));
  }
  return files;
}

// packages/<name>/src and apps/<name>/src: the only directories we cruise, so build output is never a cruise root.
function srcDirs() {
  return ROOTS.flatMap((root) =>
    readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && existsSync(join(root, entry.name, 'src')))
      .map((entry) => `${root}/${entry.name}/src`),
  );
}

const SRC_DIRS = srcDirs();
const onDisk = new Set(SRC_DIRS.flatMap(tsFilesUnder).map(toPosix));

// ---------------------------------------------------------------------------------------------------------------
// dependency-cruiser

let raw;
try {
  raw = execFileSync(join('node_modules', '.bin', 'depcruise'), [...SRC_DIRS, '--config', '.dependency-cruiser.cjs', '--output-type', 'json'], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
} catch (error) {
  // depcruise exits non-zero when it finds violations; the JSON report is still on stdout.
  raw = error.stdout;
  if (!raw) throw error;
}

const { modules, summary } = JSON.parse(raw);
const checked = new Set(modules.map((m) => m.source).filter((s) => /^(packages|apps)\/[^/]+\/src\/.+\.ts$/.test(s)));
const missing = [...onDisk].filter((f) => !checked.has(f)).sort();
const unexpected = [...checked].filter((f) => !onDisk.has(f)).sort();

// ---------------------------------------------------------------------------------------------------------------
// Syntax checks

// Members that load modules or native code without an import edge. Rejected in packages on any receiver,
// whether reached as obj.name, obj['name'] or destructured ({ name } = obj).
const LOADER_MEMBERS = new Set(['getBuiltinModule', 'binding', '_linkedBinding', 'dlopen', '_load', '_resolveFilename']);
// Globals that lead to those loaders or run code from strings. Packages may not reference them, except process.env
// reads; apps may.
const RUNTIME_GLOBALS = new Set(['process', 'globalThis', 'global', 'module', 'eval', 'Function']);
// Vitest helpers that load or replace a module by specifier.
const VI_LOADERS = new Set(['importActual', 'importMock', 'mock', 'doMock', 'unmock', 'doUnmock']);
// The ones whose names are distinctive enough to reject on any receiver other than vi.
const VI_ONLY_NAMES = new Set(['importActual', 'importMock', 'doMock', 'doUnmock']);

const unwrap = (n) => {
  while (ts.isParenthesizedExpression(n) || ts.isAsExpression(n) || ts.isNonNullExpression(n) || ts.isSatisfiesExpression(n)) {
    n = n.expression;
  }
  return n;
};

/** Name of the member a node accesses, if it is a member access or destructuring key; otherwise undefined. */
function memberName(node) {
  const text = (n) => (n && (ts.isIdentifier(n) || ts.isStringLiteralLike(n)) ? n.text : undefined);
  if (ts.isPropertyAccessExpression(node)) return text(node.name);
  if (ts.isElementAccessExpression(node)) return text(node.argumentExpression);
  if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent)) return text(node.propertyName ?? node.name);
  return undefined;
}

/** True if an identifier is a value or type reference, not a property name, declaration key or import name. */
function isReference(node) {
  const parent = node.parent;
  if (ts.isPropertyAccessExpression(parent) && parent.name === node) return false;
  if (ts.isQualifiedName(parent) && parent.right === node) return false;
  if (ts.isBindingElement(parent) && parent.propertyName === node) return false;
  if (ts.isImportSpecifier(parent) || ts.isExportSpecifier(parent)) return false;
  if (
    (ts.isPropertyAssignment(parent) ||
      ts.isPropertyDeclaration(parent) ||
      ts.isPropertySignature(parent) ||
      ts.isMethodDeclaration(parent) ||
      ts.isMethodSignature(parent) ||
      ts.isGetAccessorDeclaration(parent) ||
      ts.isSetAccessorDeclaration(parent) ||
      ts.isEnumMember(parent)) &&
    parent.name === node
  ) {
    return false;
  }
  return true;
}

/** True if `node` (a process reference) is the receiver of a .env / ['env'] read. */
function isProcessEnvRead(node) {
  const parent = node.parent;
  return (ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent)) && parent.expression === node && memberName(parent) === 'env';
}

/**
 * Scans one source file. Returns
 *   problems: `file:line: problem` strings for imports the boundary rules cannot check;
 *   viEdges:  { file, line, method, specifier } for literal vitest loader calls, to be checked against the rules.
 * Everywhere: import() and free require() calls take exactly one bare string literal, and require is used only so;
 *   vitest loaders take a bare string literal and vi is used only as vi.<method>.
 * In packages (apps may load anything): no import.meta.resolve, no createRequire, no loader members on any receiver,
 *   no x.constructor.constructor chains, and no references to process (except process.env reads), globalThis,
 *   global, module, eval or Function.
 */
function scan(file) {
  const text = readFileSync(file, 'utf8');
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const inPackage = file.startsWith('packages/');
  const problems = [];
  const viEdges = [];
  const lineOf = (node) => source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
  const report = (node, problem) => problems.push(`${file}:${lineOf(node)}: ${problem}`);
  const literalCall = (call) => call.arguments.length === 1 && ts.isStringLiteral(call.arguments[0]);

  // Local names bound to vitest's vi: the global `vi`, plus `import { vi as v } from 'vitest'`.
  const viNames = new Set(['vi']);
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    if (statement.moduleSpecifier.text !== 'vitest') continue;
    const bindings = statement.importClause?.namedBindings;
    if (bindings && ts.isNamedImports(bindings)) {
      for (const el of bindings.elements) if ((el.propertyName ?? el.name).text === 'vi') viNames.add(el.name.text);
    }
  }
  // vi itself: a bound name, or any `<expr>.vi` (namespace import, dynamic import of vitest).
  const isVi = (n) => {
    n = unwrap(n);
    return (ts.isIdentifier(n) && viNames.has(n.text)) || (ts.isPropertyAccessExpression(n) && n.name.text === 'vi');
  };

  const visit = (node) => {
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword && !literalCall(node)) {
      report(node, 'import() must take a single plain string literal so the boundary rules can check it');
    }

    // require: only free references count; permissions.require or { require: true } are ordinary property names.
    if (ts.isIdentifier(node) && node.text === 'require' && isReference(node)) {
      const call = node.parent;
      const isCallee = ts.isCallExpression(call) && call.expression === node;
      if (!isCallee || !literalCall(call)) {
        report(node, 'require must be called directly with a single plain string literal');
      }
    }

    // Vitest loaders.
    const name = memberName(node);
    if (name !== undefined && VI_LOADERS.has(name) && !ts.isBindingElement(node) && isVi(node.expression)) {
      const call = node.parent;
      const isCallee = ts.isCallExpression(call) && call.expression === node;
      const first = isCallee ? call.arguments[0] : undefined;
      if (!isCallee || !first || !ts.isStringLiteral(first) || !ts.isPropertyAccessExpression(node)) {
        report(node, `vi.${name} must be called as vi.${name}('<plain string literal>', ...) so the boundary rules can check it`);
      } else {
        viEdges.push({ file, line: lineOf(node), method: name, specifier: first.text });
      }
    } else if (name !== undefined && VI_ONLY_NAMES.has(name)) {
      report(node, `${name} may only be called as vi.${name}('<plain string literal>', ...)`);
    }
    // vi may only be the receiver of a property access (vi.fn(), vi.mock('x')), never aliased or indexed.
    const isViNode = (ts.isIdentifier(node) && viNames.has(node.text) && isReference(node)) || (ts.isPropertyAccessExpression(node) && node.name.text === 'vi');
    if (isViNode && !(ts.isPropertyAccessExpression(node.parent) && node.parent.expression === node)) {
      report(node, 'vi may only be used as vi.<method>(...); aliasing or indexing it hides module loads');
    }

    if (inPackage) {
      if (name !== undefined && LOADER_MEMBERS.has(name)) {
        report(node, `${name} is not allowed in packages: it loads code or built-ins the boundary rules cannot check`);
      }
      // x.constructor.constructor is Function; a single .constructor (error.constructor) is ordinary code.
      if (name === 'constructor' && !ts.isBindingElement(node) && memberName(unwrap(node.expression)) === 'constructor') {
        report(node, 'constructor.constructor is not allowed in packages: it reaches Function, which runs code from strings');
      }
      if (ts.isIdentifier(node) && RUNTIME_GLOBALS.has(node.text) && isReference(node)) {
        if (!(node.text === 'process' && isProcessEnvRead(node))) {
          const allowed = node.text === 'process' ? ' (only process.env reads are)' : '';
          report(node, `${node.text} is not allowed in packages${allowed}: it reaches loaders the boundary rules cannot check`);
        }
      }
      if (
        ts.isPropertyAccessExpression(node) &&
        ts.isMetaProperty(node.expression) &&
        node.expression.keywordToken === ts.SyntaxKind.ImportKeyword &&
        node.name.text === 'resolve'
      ) {
        report(node, 'import.meta.resolve is not allowed in packages: the boundary rules cannot check it');
      }
      if (ts.isIdentifier(node) && node.text === 'createRequire') {
        report(node, 'createRequire is not allowed in packages: the boundary rules cannot check what it loads');
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { problems, viEdges };
}

const scans = [...onDisk].sort().map(scan);
const uncheckable = scans.flatMap((s) => s.problems);
const viEdges = scans.flatMap((s) => s.viEdges);

// ---------------------------------------------------------------------------------------------------------------
// Vitest specifiers against the forbidden rules

// Resolve the way dependency-cruiser does for our sources: tsconfig.depcruise.json (paths to src), symlinks
// followed into pnpm's store, node built-ins reported without the node: prefix as core modules.
const tsconfig = ts.getParsedCommandLineOfConfigFile('tsconfig.depcruise.json', {}, {
  ...ts.sys,
  onUnRecoverableConfigFileDiagnostic: (d) => {
    throw new Error(ts.flattenDiagnosticMessageText(d.messageText, '\n'));
  },
});

function resolveSpecifier(specifier, fromFile) {
  if (isBuiltin(specifier)) return { resolved: specifier.replace(/^node:/, ''), core: true, couldNotResolve: false };
  const result = ts.resolveModuleName(specifier, resolve(fromFile), tsconfig.options, ts.sys, undefined, undefined, ts.ModuleKind.ESNext);
  const target = result.resolvedModule?.resolvedFileName;
  if (!target) return { resolved: specifier, core: false, couldNotResolve: true };
  return { resolved: toPosix(relative(process.cwd(), target)), core: false, couldNotResolve: false };
}

const { forbidden } = createRequire(import.meta.url)('../.dependency-cruiser.cjs');
const asList = (v) => (v === undefined ? [] : Array.isArray(v) ? v : [v]);
const matchesAny = (patterns, s) => asList(patterns).some((p) => new RegExp(p).test(s));

/** Names of the forbidden rules an edge breaks. Fails loudly on a rule shape this evaluator does not understand. */
function brokenRules(from, to) {
  return forbidden
    .filter((rule) => {
      const unknown = [...Object.keys(rule.from), ...Object.keys(rule.to)].filter(
        (k) => !['path', 'pathNot', 'dependencyTypesNot', 'circular', 'couldNotResolve'].includes(k),
      );
      if (unknown.length > 0) throw new Error(`check-boundaries cannot evaluate rule ${rule.name} (${unknown.join(', ')})`);
      if (rule.from.path !== undefined && !matchesAny(rule.from.path, from)) return false;
      if (matchesAny(rule.from.pathNot, from)) return false;
      if (rule.to.circular) return false;
      if (rule.to.couldNotResolve) return to.couldNotResolve;
      if (rule.to.path !== undefined && !matchesAny(rule.to.path, to.resolved)) return false;
      if (matchesAny(rule.to.pathNot, to.resolved)) return false;
      if (to.core && asList(rule.to.dependencyTypesNot).includes('core')) return false;
      return true;
    })
    .map((rule) => rule.name);
}

const viViolations = viEdges.flatMap((edge) => {
  const to = resolveSpecifier(edge.specifier, edge.file);
  return brokenRules(edge.file, to).map((rule) => `${rule}: ${edge.file}:${edge.line} vi.${edge.method}('${edge.specifier}') → ${to.resolved}`);
});

// ---------------------------------------------------------------------------------------------------------------
// Report

let failed = false;
if (nonSourceEntries.length > 0) {
  console.error(`✖ ${nonSourceEntries.length} file(s) under src are neither .ts nor .json; only .ts sources are scanned and cruised:`);
  for (const f of nonSourceEntries.sort()) console.error(`    ${f}`);
  failed = true;
}
if (uncheckable.length > 0) {
  console.error(`✖ ${uncheckable.length} import(s) the boundary rules cannot check:`);
  for (const p of uncheckable) console.error(`    ${p}`);
  failed = true;
}
for (const v of viViolations) console.error(`✖ ${v}`);
if (viViolations.length > 0) {
  console.error(`✖ ${viViolations.length} vitest loader violation(s)`);
  failed = true;
}
for (const v of summary.violations) {
  console.error(`✖ ${v.rule.name}: ${v.from} → ${v.to}`);
}
if (summary.error > 0) {
  console.error(`✖ ${summary.error} boundary violation(s)`);
  failed = true;
}
if (missing.length > 0) {
  console.error(`✖ ${missing.length} source file(s) on disk were not checked by dependency-cruiser:`);
  for (const f of missing) console.error(`    ${f}`);
  failed = true;
}
if (unexpected.length > 0) {
  console.error(`✖ dependency-cruiser reported ${unexpected.length} source file(s) not found on disk:`);
  for (const f of unexpected) console.error(`    ${f}`);
  failed = true;
}
if (failed) process.exit(1);
console.log(
  `✔ boundaries hold: all ${checked.size} source files checked, ${summary.totalDependenciesCruised} imports, ${viEdges.length} vitest loader specifiers`,
);
