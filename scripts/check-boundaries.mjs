// Runs the dependency-cruiser boundary rules and fails if they found a violation OR did not check every source file.
// The second part matters: if dependency-cruiser cannot parse TypeScript, or an exclude pattern is too broad, it
// reports "no violations" for files it never looked at, which would make this gate pass while checking nothing.
// So the set of .ts files under packages/*/src and apps/*/src on disk must equal the set dependency-cruiser checked.
// Static analysis also only sees imports whose specifier is a string literal. import(('../x')), import('../' + x),
// template literals or a require() reached another way produce no dependency edge, so no rule runs. Those forms
// are rejected outright (see findUncheckableImports).
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';

const ROOTS = ['packages', 'apps'];

// .ts is the only source type we scan and cruise. Anything else under src (.mts, .cts, .tsx, .js, a symlink,
// a stray file) could be compiled or loaded without being checked, so it fails the gate instead.
const nonTsEntries = [];

function tsFilesUnder(dir) {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...tsFilesUnder(path));
    else if (entry.isFile() && path.endsWith('.ts')) files.push(path);
    else nonTsEntries.push(path.split('\\').join('/'));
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
const onDisk = new Set(SRC_DIRS.flatMap(tsFilesUnder).map((f) => f.split('\\').join('/')));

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

// Members that load modules or native code without an import edge. Rejected in packages on any receiver,
// whether reached as obj.name, obj['name'] or destructured ({ name } = obj).
const LOADER_MEMBERS = new Set(['getBuiltinModule', 'binding', '_linkedBinding', 'dlopen', '_load', '_resolveFilename', 'constructor']);
// Globals that lead to those loaders (or run code from strings). Packages use none of them; apps may.
const RUNTIME_GLOBALS = new Set(['process', 'globalThis', 'global', 'module', 'eval', 'Function']);

/** Name of the member a node accesses, if it is a member access or destructuring key; otherwise undefined. */
function memberName(node) {
  const text = (n) => (n && (ts.isIdentifier(n) || ts.isStringLiteralLike(n)) ? n.text : undefined);
  if (ts.isPropertyAccessExpression(node)) return text(node.name);
  if (ts.isElementAccessExpression(node)) return text(node.argumentExpression);
  if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent)) return text(node.propertyName ?? node.name);
  return undefined;
}

function isLoaderMember(node) {
  const name = memberName(node);
  return name !== undefined && LOADER_MEMBERS.has(name);
}

/** True if an identifier is a value or type reference, not a property name or declaration key. */
function isReference(node) {
  const parent = node.parent;
  if (ts.isPropertyAccessExpression(parent) && parent.name === node) return false;
  if (ts.isQualifiedName(parent) && parent.right === node) return false;
  if (ts.isBindingElement(parent) && parent.propertyName === node) return false;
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
 * Imports dependency-cruiser cannot see, as `file:line: problem` strings.
 * Everywhere: import() and require() must take exactly one bare string literal (no parentheses, concatenation
 * or template literal), and `require` may not be used except as such a call.
 * In packages (apps may load anything): no import.meta.resolve, no createRequire, no loader members
 * (process.getBuiltinModule, process.binding, process.dlopen, Module._load, x.constructor, ...) on any receiver,
 * and no references to process, globalThis, global, module, eval or Function.
 * This is a syntactic gate, not a sandbox: it closes the routes we know of, and review still matters.
 */
function findUncheckableImports(file) {
  const text = readFileSync(file, 'utf8');
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const inPackage = file.startsWith('packages/');
  const problems = [];
  const report = (node, problem) => {
    const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
    problems.push(`${file}:${line + 1}: ${problem}`);
  };
  const literalCall = (call) => call.arguments.length === 1 && ts.isStringLiteral(call.arguments[0]);

  const visit = (node) => {
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword && !literalCall(node)) {
      report(node, 'import() must take a single plain string literal so the boundary rules can check it');
    }
    if (ts.isIdentifier(node) && node.text === 'require') {
      const call = node.parent;
      const isCallee = ts.isCallExpression(call) && call.expression === node;
      if (!isCallee || !literalCall(call)) {
        report(node, 'require must be called directly with a single plain string literal');
      }
    }
    if (inPackage) {
      if (isLoaderMember(node)) {
        report(node, `${memberName(node)} is not allowed in packages: it loads code or built-ins the boundary rules cannot check`);
      }
      if (ts.isIdentifier(node) && RUNTIME_GLOBALS.has(node.text) && isReference(node)) {
        report(node, `${node.text} is not allowed in packages: it reaches loaders the boundary rules cannot check`);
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
  return problems;
}

const uncheckable = [...onDisk].sort().flatMap(findUncheckableImports);

let failed = false;
if (nonTsEntries.length > 0) {
  console.error(`✖ ${nonTsEntries.length} file(s) under src are not .ts; only .ts sources are scanned and cruised:`);
  for (const f of nonTsEntries.sort()) console.error(`    ${f}`);
  failed = true;
}
if (uncheckable.length > 0) {
  console.error(`✖ ${uncheckable.length} import(s) the boundary rules cannot check:`);
  for (const p of uncheckable) console.error(`    ${p}`);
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
console.log(`✔ boundaries hold: all ${checked.size} source files checked, ${summary.totalDependenciesCruised} imports`);
