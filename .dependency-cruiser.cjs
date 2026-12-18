/**
 * Package boundaries: the "May depend on" table in README.md, enforced. CI fails on any violation.
 *
 *   core                          nothing outside itself: no Node, Discord, database or npm packages.
 *   config                        zod.
 *   db                            drizzle-orm.
 *   discord-node                  core, config, discord.js, and node:http / node:net for /readyz.
 *   automod, moderation, reports, recognition  core. No discord.js, no Drizzle, no Node built-ins, no other toolkit package.
 *   apps/*                        anything.
 *
 * Test files (*.test.ts) follow the same rules as their package, and may also import @dctk/core/testing,
 * vitest and Node built-ins. Nothing else is exempt. @dctk/core/testing is test-only in packages (apps may use it).
 * No source file may import build output (the dist folder of any package or app).
 */

/** Path patterns for an npm package, installed flat or through pnpm's virtual store. */
function npm(name) {
  const escaped = name.replace(/[.]/g, '\\.');
  return [`^node_modules/${escaped}/`, `^node_modules/\\.pnpm/${escaped}@`];
}

/** Node built-ins as dependency-cruiser resolves them (it drops the `node:` prefix). */
function builtin(...names) {
  return `^(node:)?(${names.join('|')})$`;
}

const pkg = (name) => `^packages/${name}/src/`;
const TEST = '\\.test\\.ts$';

/** What each package may import besides its own src. Keep in step with the README table. */
const PACKAGES = {
  core: { allow: [] },
  config: { allow: [...npm('zod')] },
  db: { allow: [...npm('drizzle-orm')] },
  'discord-node': {
    allow: [pkg('core'), pkg('config'), ...npm('discord.js'), builtin('http', 'net')],
  },
  automod: { allow: [pkg('core')] },
  moderation: { allow: [pkg('core')] },
  reports: { allow: [pkg('core')] },
  recognition: { allow: [pkg('core')] },
};

/** Extra imports a test file may use on top of its package's allowance. Node built-ins are allowed separately. */
const TEST_EXTRAS = ['^packages/core/src/testing\\.ts$', ...npm('vitest')];

const packageRules = Object.entries(PACKAGES).flatMap(([name, { allow }]) => [
  {
    name: `${name}-may-depend-on`,
    severity: 'error',
    comment: `packages/${name} may import only what the README "May depend on" table lists for it.`,
    from: { path: pkg(name), pathNot: TEST },
    to: { pathNot: [pkg(name), ...allow] },
  },
  {
    name: `${name}-tests-may-depend-on`,
    severity: 'error',
    comment: `Tests in packages/${name} follow the package rules, plus @dctk/core/testing, vitest and Node built-ins.`,
    from: { path: `${pkg(name)}.*${TEST}` },
    to: { pathNot: [pkg(name), ...allow, ...TEST_EXTRAS], dependencyTypesNot: ['core'] },
  },
]);

/** @type {import('dependency-cruiser').IConfiguration} */
module.exports = {
  forbidden: [
    ...packageRules,
    {
      name: 'no-build-output',
      severity: 'error',
      comment: 'Source imports source. Build output (packages/*/dist, apps/*/dist) is never a valid import target.',
      from: { path: '^(packages|apps)/[^/]+/src/' },
      to: { path: '^(packages|apps)/[^/]+/dist/' },
    },
    {
      name: 'core-testing-is-test-only',
      severity: 'error',
      comment: '@dctk/core/testing is for tests and apps; package code must not ship it.',
      from: { path: '^packages/[^/]+/src/', pathNot: TEST },
      to: { path: '^packages/core/src/testing\\.ts$' },
    },
    {
      name: 'no-unknown-package',
      severity: 'error',
      comment: 'Every package under packages/ needs an entry in .dependency-cruiser.cjs (and the README table).',
      from: { path: '^packages/', pathNot: `^packages/(${Object.keys(PACKAGES).join('|')})/` },
      to: {},
    },
    {
      name: 'no-circular',
      severity: 'error',
      from: {},
      to: { circular: true },
    },
    {
      name: 'not-to-unresolvable',
      severity: 'error',
      from: {},
      to: { couldNotResolve: true },
    },
  ],
  options: {
    // No exclude: an excluded path vanishes as an import target too, so a src file importing ../../db/dist/x.js
    // (or an npm package's dist folder) would pass unchecked. scripts/check-boundaries.mjs cruises only
    // packages/*/src and apps/*/src; build output then appears only as an import target, never followed.
    doNotFollow: { path: ['node_modules', '^(packages|apps)/[^/]+/dist/'] },
    tsPreCompilationDeps: true,
    tsConfig: { fileName: 'tsconfig.depcruise.json' },
    combinedDependencies: true,
    enhancedResolveOptions: {
      exportsFields: ['exports'],
      conditionNames: ['types', 'import', 'default'],
      extensions: ['.ts', '.d.ts', '.js'],
    },
  },
};
