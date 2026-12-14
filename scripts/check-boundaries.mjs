// Runs the dependency-cruiser boundary rules and fails if they found a violation OR checked too little.
// The second part matters: if dependency-cruiser cannot parse TypeScript it reports "no violations"
// after checking zero files, which would make this gate pass forever while checking nothing.
import { execFileSync } from 'node:child_process';
import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

function countSources(dir) {
  let n = 0;
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry === 'dist') continue;
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) n += countSources(path);
    else if (path.endsWith('.ts') && path.includes('/src/')) n += 1;
  }
  return n;
}

let raw;
try {
  raw = execFileSync(join('node_modules', '.bin', 'depcruise'), ['packages', 'apps', '--config', '.dependency-cruiser.cjs', '--output-type', 'json'], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
} catch (error) {
  // depcruise exits non-zero when it finds violations; the JSON report is still on stdout.
  raw = error.stdout;
  if (!raw) throw error;
}

const { modules, summary } = JSON.parse(raw);
const expected = countSources('packages') + countSources('apps');
const checked = modules.filter((m) => /^(packages|apps)\/[^/]+\/src\/.+\.ts$/.test(m.source)).length;

for (const v of summary.violations) {
  console.error(`✖ ${v.rule.name}: ${v.from} → ${v.to}`);
}
if (checked < expected) {
  console.error(`✖ only ${checked} of ${expected} TypeScript source files were checked; the boundary check is not working`);
  process.exit(1);
}
if (summary.error > 0) {
  console.error(`✖ ${summary.error} boundary violation(s)`);
  process.exit(1);
}
console.log(`✔ boundaries hold: ${checked} source files, ${summary.totalDependenciesCruised} imports checked`);
