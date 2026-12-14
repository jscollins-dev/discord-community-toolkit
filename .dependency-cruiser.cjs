/**
 * Package boundaries. CI fails on any violation.
 *
 *   core                          imports nothing outside itself: no Node, Discord, database or npm packages.
 *   automod, moderation, reports  import only themselves and @dctk/core. No discord.js, no Drizzle,
 *                                 no Node built-ins, no other toolkit package.
 *   config                        may use zod only.
 *
 * Test files may import vitest; the rules apply to everything else.
 */
const FEATURES = '(automod|moderation|reports)';

/** @type {import('dependency-cruiser').IConfiguration} */
module.exports = {
  forbidden: [
    {
      name: 'features-depend-only-on-core',
      severity: 'error',
      comment: 'Feature packages return effects; only adapters may touch Discord, the database or Node.',
      from: { path: `^packages/${FEATURES}/src/`, pathNot: '\\.test\\.ts$' },
      to: { pathNot: [`^packages/$1/src/`, '^packages/core/'] },
    },
    {
      name: 'core-is-runtime-neutral',
      severity: 'error',
      comment: 'core must run anywhere: no imports outside packages/core.',
      from: { path: '^packages/core/src/', pathNot: '\\.test\\.ts$' },
      to: { pathNot: '^packages/core/src/' },
    },
    {
      name: 'config-uses-zod-only',
      severity: 'error',
      from: { path: '^packages/config/src/', pathNot: '\\.test\\.ts$' },
      to: { pathNot: ['^packages/config/src/', '^node_modules/zod/', '^node_modules/\\.pnpm/zod@'] },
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
    doNotFollow: { path: 'node_modules' },
    exclude: { path: '(^|/)dist/' },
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
