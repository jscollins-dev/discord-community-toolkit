// Runs the dependency-cruiser boundary rules and fails if they found a violation OR did not check every source file.
// The second part matters: if dependency-cruiser cannot parse TypeScript, or an exclude pattern is too broad, it
// reports "no violations" for files it never looked at, which would make this gate pass while checking nothing.
// So the set of .ts files under packages/*/src and apps/*/src on disk must equal the set dependency-cruiser checked.
import { execFileSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';

const ROOTS = ['packages', 'apps'];

function tsFilesUnder(dir) {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...tsFilesUnder(path));
    else if (entry.isFile() && path.endsWith('.ts')) files.push(path);
  }
  return files;
}

function sourcesOnDisk() {
  const files = [];
  for (const root of ROOTS) {
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const src = join(root, entry.name, 'src');
      try {
        files.push(...tsFilesUnder(src));
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
  }
  return new Set(files.map((f) => f.split('\\').join('/')));
}

let raw;
try {
  raw = execFileSync(join('node_modules', '.bin', 'depcruise'), [...ROOTS, '--config', '.dependency-cruiser.cjs', '--output-type', 'json'], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
} catch (error) {
  // depcruise exits non-zero when it finds violations; the JSON report is still on stdout.
  raw = error.stdout;
  if (!raw) throw error;
}

const { modules, summary } = JSON.parse(raw);
const onDisk = sourcesOnDisk();
const checked = new Set(modules.map((m) => m.source).filter((s) => /^(packages|apps)\/[^/]+\/src\/.+\.ts$/.test(s)));
const missing = [...onDisk].filter((f) => !checked.has(f)).sort();
const unexpected = [...checked].filter((f) => !onDisk.has(f)).sort();

let failed = false;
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
