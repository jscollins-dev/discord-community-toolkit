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
import { existsSync, readdirSync } from 'node:fs';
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
// Syntax checks, with the TypeScript type checker
//
// One ts.Program over the cruised files, with the same compiler options dependency-cruiser resolves with, so checks
// ask what a name *is* (the global require, Vitest's VitestUtils.mock) instead of guessing from its spelling.

const tsconfig = ts.getParsedCommandLineOfConfigFile('tsconfig.depcruise.json', {}, {
  ...ts.sys,
  onUnRecoverableConfigFileDiagnostic: (d) => {
    throw new Error(ts.flattenDiagnosticMessageText(d.messageText, '\n'));
  },
});
const program = ts.createProgram([...onDisk].map((f) => resolve(f)), tsconfig.options);
const checker = program.getTypeChecker();
// The Vitest checks find loaders through VitestUtils' declarations. If those types are not in the program, the
// checks would quietly find nothing, so that is a failure in itself.
const vitestTypesLoaded = program
  .getSourceFiles()
  .some((sf) => /\/node_modules\/(\.pnpm\/vitest@[^/]+\/node_modules\/)?vitest\//.test(sf.fileName.split(sep).join('/')) &&
    sf.statements.some((st) => ts.isInterfaceDeclaration(st) && st.name.text === 'VitestUtils'));
if (!vitestTypesLoaded) {
  console.error('✖ Vitest types (VitestUtils) are not in the TypeScript program; the Vitest loader checks cannot run');
  process.exit(1);
}

// Members that load modules or native code without an import edge. Rejected in packages (tests included) when the
// receiver is Node's process or module object or node:module's Module, whether reached as obj.name, obj['name'] or
// destructured ({ name } = obj). The same name on an ordinary object (options.binding) is fine.
const LOADER_MEMBERS = new Set(['getBuiltinModule', 'binding', '_linkedBinding', 'dlopen', '_load', '_resolveFilename']);
// The @types/node types of those receivers: NodeJS.Process, NodeJS.Module / NodeModule, and node:module's Module.
const RUNTIME_RECEIVER_TYPES = new Set(['Process', 'Module', 'NodeModule']);
const RUNTIME_RECEIVER_GLOBALS = new Set(['process', 'module']);
const NODE_TYPES_PACKAGE = /\/node_modules\/(\.pnpm\/@types\+node@[^/]+\/node_modules\/)?@types\/node\//;
// Globals that lead to those loaders or run code from strings. Non-test package code may not reference them, except
// process.env reads; tests and apps may (they run in Node and use process.cwd() and the like). Only the real globals
// count: a local binding with the same name is ordinary code.
const RUNTIME_GLOBALS = new Set(['process', 'globalThis', 'global', 'module', 'eval', 'Function']);
// Vitest helpers that load or replace a module by specifier: members of Vitest's VitestUtils (the type of both
// `vi` and `vitest`).
const VI_LOADERS = new Set(['importActual', 'importMock', 'mock', 'doMock', 'unmock', 'doUnmock']);
const VITEST_PACKAGE = /\/node_modules\/(\.pnpm\/vitest@[^/]+\/node_modules\/)?vitest\//;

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

/**
 * True if an identifier refers to the runtime global of that name: no symbol at all, or a symbol declared only
 * ambiently (lib, @types/node, or `declare` in our own code, which creates no runtime binding). A local variable,
 * parameter, import or destructured property with the same name is not the global.
 */
function isGlobalReference(node) {
  const symbol = checker.getSymbolAtLocation(node);
  if (!symbol || !symbol.declarations || symbol.declarations.length === 0) return true;
  return symbol.declarations.every((d) => d.getSourceFile().isDeclarationFile || (d.flags & ts.NodeFlags.Ambient) !== 0);
}

/** True if a type is Node's process or module object, or node:module's Module class, as @types/node declares them. */
function isNodeRuntimeType(type) {
  const symbol = type.getSymbol();
  if (!symbol || !RUNTIME_RECEIVER_TYPES.has(symbol.getName())) return false;
  return (symbol.declarations ?? []).some((d) => NODE_TYPES_PACKAGE.test(toPosix(d.getSourceFile().fileName)));
}

/**
 * True if a loader member access (obj.name, obj['name'], or a { name } destructuring element) reads from Node's
 * process/module object or Module. Casts are looked through ((process as any).binding), and the global process
 * and module identifiers count even if their type could not be resolved.
 */
function isRuntimeLoaderReceiver(node) {
  let receiver;
  if (ts.isBindingElement(node)) {
    const declaration = node.parent.parent;
    receiver = ts.isVariableDeclaration(declaration) && declaration.initializer ? unwrap(declaration.initializer) : undefined;
    if (isNodeRuntimeType(checker.getTypeAtLocation(node.parent))) return true;
  } else {
    receiver = unwrap(node.expression);
  }
  if (!receiver) return false;
  if (isNodeRuntimeType(checker.getTypeAtLocation(receiver))) return true;
  return ts.isIdentifier(receiver) && RUNTIME_RECEIVER_GLOBALS.has(receiver.text) && isGlobalReference(receiver);
}

/** True if `node` (a process reference) is the receiver of a .env / ['env'] read. */
function isProcessEnvRead(node) {
  const parent = node.parent;
  return (ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent)) && parent.expression === node && memberName(parent) === 'env';
}

/** If `decl` sits inside a VitestUtils loader member declared in the vitest package, that member's name. */
function vitestLoaderOf(decl) {
  if (!VITEST_PACKAGE.test(toPosix(decl.getSourceFile().fileName))) return undefined;
  for (let n = decl; n; n = n.parent) {
    if ((ts.isMethodSignature(n) || ts.isPropertySignature(n)) && ts.isInterfaceDeclaration(n.parent) && n.parent.name.text === 'VitestUtils') {
      const name = n.name && ts.isIdentifier(n.name) ? n.name.text : undefined;
      return name !== undefined && VI_LOADERS.has(name) ? name : undefined;
    }
  }
  return undefined;
}

/** The Vitest loader an expression evaluates to (vi.mock, vitest.mock, an alias of either), by its type. */
function vitestLoaderAt(node) {
  const declarations = checker.getTypeAtLocation(node).getSymbol()?.declarations ?? [];
  for (const d of declarations) {
    const name = vitestLoaderOf(d);
    if (name !== undefined) return name;
  }
  return undefined;
}

/**
 * Scans one source file. Returns
 *   problems: `file:line: problem` strings for imports the boundary rules cannot check;
 *   viEdges:  { file, line, method, specifier } for Vitest loader calls, to be checked against the rules.
 * Everywhere: import() takes a bare string literal (plus, optionally, an object-literal attributes argument); the global require is only called directly with one;
 *   Vitest loaders are only called directly, with a bare string literal or a literal import('...') first argument.
 * In packages, tests included (apps may load anything): no import.meta.resolve, no createRequire, no loader members
 *   on process / module / Module, and no x.constructor.constructor chains.
 * In non-test package code only: no references to the globals process (except process.env reads), globalThis,
 *   global, module, eval or Function.
 */
function scan(file) {
  const source = program.getSourceFile(resolve(file));
  if (!source) throw new Error(`check-boundaries: ${file} is not in the TypeScript program`);
  const inPackage = file.startsWith('packages/');
  const isTest = file.endsWith('.test.ts');
  const problems = [];
  const viEdges = [];
  const lineOf = (node) => source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
  const report = (node, problem) => problems.push(`${file}:${lineOf(node)}: ${problem}`);
  // import('<literal>'), optionally with an object-literal second argument for import attributes
  // (import('./x.json', { with: { type: 'json' } })). Attributes do not change resolution; the literal is the specifier.
  const isLiteralImport = (n) =>
    ts.isCallExpression(n) &&
    n.expression.kind === ts.SyntaxKind.ImportKeyword &&
    (n.arguments.length === 1 || (n.arguments.length === 2 && ts.isObjectLiteralExpression(n.arguments[1]))) &&
    ts.isStringLiteral(n.arguments[0]);

  const visit = (node) => {
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword && !isLiteralImport(node)) {
      report(node, "import() must take a plain string literal (optionally with an object-literal attributes argument) so the boundary rules can check it");
    }

    const isExpressionRef =
      (ts.isIdentifier(node) && isReference(node)) || ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node);

    // The global require, only: const { require } = permissions is a local binding.
    if (ts.isIdentifier(node) && node.text === 'require' && isReference(node) && isGlobalReference(node)) {
      const call = node.parent;
      const isCallee = ts.isCallExpression(call) && call.expression === node;
      if (!isCallee || call.arguments.length !== 1 || !ts.isStringLiteral(call.arguments[0])) {
        report(node, 'require must be called directly with a single plain string literal');
      }
    }

    // Vitest loaders, found by type: vi.mock, vitest.mock, a renamed import, an alias or a destructured copy.
    const loader = isExpressionRef ? vitestLoaderAt(node) : undefined;
    if (loader !== undefined) {
      const call = node.parent;
      const isCallee = ts.isCallExpression(call) && call.expression === node;
      const first = isCallee ? call.arguments[0] : undefined;
      if (first && ts.isStringLiteral(first)) {
        viEdges.push({ file, line: lineOf(node), method: loader, specifier: first.text });
      } else if (first && isLiteralImport(first)) {
        // vi.mock(import('./x.js'), ...): the typed form. The inner import() is also an ordinary cruised edge.
        viEdges.push({ file, line: lineOf(node), method: loader, specifier: first.arguments[0].text });
      } else {
        report(node, `vi.${loader} must be called directly with a plain string literal or import('<literal>') so the boundary rules can check it`);
      }
    }

    if (inPackage) {
      const name = memberName(node);
      if (name !== undefined && LOADER_MEMBERS.has(name) && isRuntimeLoaderReceiver(node)) {
        report(node, `${name} is not allowed in packages: it loads code or built-ins the boundary rules cannot check`);
      }
      // x.constructor.constructor is Function; a single .constructor (error.constructor) is ordinary code.
      if (name === 'constructor' && !ts.isBindingElement(node) && memberName(unwrap(node.expression)) === 'constructor') {
        report(node, 'constructor.constructor is not allowed in packages: it reaches Function, which runs code from strings');
      }
      if (!isTest && ts.isIdentifier(node) && RUNTIME_GLOBALS.has(node.text) && isReference(node) && isGlobalReference(node)) {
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
const uncheckable = [...new Set(scans.flatMap((s) => s.problems))];
const viEdges = scans.flatMap((s) => s.viEdges);

// ---------------------------------------------------------------------------------------------------------------
// Vitest specifiers against the forbidden rules

// Resolve the way dependency-cruiser does for our sources: tsconfig.depcruise.json (paths to src), symlinks
// followed into pnpm's store, node built-ins reported without the node: prefix as core modules.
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
