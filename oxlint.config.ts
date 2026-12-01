import { defineConfig } from 'oxlint'

export default defineConfig({
  ignorePatterns: [
    '**/node_modules/**',
    '**/out/**',
    '**/dist/**',
    '**/release/**',
    '**/coverage/**',
    '**/playwright-report/**',
    '**/test-results/**',
    '**/generated/**',
    '**/test-fixtures/raw/**',
    '**/*.min.js',
  ],
  options: {
    typeAware: true,
    typeCheck: false,
    denyWarnings: true,
    reportUnusedDisableDirectives: 'error',
  },
  plugins: [
    'eslint',
    'typescript',
    'react',
    'import',
    'unicorn',
    'oxc',
    'jsx-a11y',
    'vitest',
    'node',
    'promise',
  ],
  jsPlugins: ['./scripts/oxlint-pact-plugin.mjs'],
  categories: {
    correctness: 'error',
    suspicious: 'error',
    perf: 'warn',
  },
  rules: {
    'import/no-cycle': 'error',
    'pact/no-async-transaction-callback': 'error',
    'react/jsx-key': 'error',
    'react/react-in-jsx-scope': 'off',
    'typescript/no-floating-promises': 'error',
    'typescript/no-misused-promises': 'error',
  },
  overrides: [
    {
      files: ['apps/desktop/src/renderer/**/*.{ts,tsx}'],
      env: { browser: true },
      rules: {
        'no-restricted-imports': [
          'error',
          {
            patterns: [
              {
                group: [
                  'electron',
                  'node:*',
                  'better-sqlite3',
                  '@pact/agent-runtime',
                  '@pact/agent-adapters',
                  '@pact/persistence',
                  '@pact/persistence/**',
                ],
                message: 'Renderer must use the DesktopBridge interface for privileged work.',
              },
              {
                regex: '(^|/|\\\\)packages[/\\\\]persistence([/\\\\]|$)',
                message: 'Renderer must use the DesktopBridge interface for privileged work.',
              },
            ],
          },
        ],
      },
    },
    {
      files: ['apps/desktop/src/renderer/**/*.{test,spec}.{ts,tsx}'],
      rules: {
        'no-restricted-imports': [
          'error',
          {
            patterns: [
              {
                group: [
                  'electron',
                  'node:*',
                  'better-sqlite3',
                  '@pact/agent-runtime',
                  '@pact/agent-adapters',
                  '@pact/persistence',
                  '@pact/persistence/**',
                  '**/packages/persistence/**',
                  '!**/packages/persistence/src/*.test-helper.js',
                  '!**/packages/persistence/src/*.test-helper.ts',
                ],
                message:
                  'Renderer tests must not import privileged runtime or persistence modules directly (except *.test-helper.* fixtures).',
              },
              {
                regex:
                  '(^|/|\\\\)packages[/\\\\]persistence[/\\\\](src|dist)[/\\\\]schema([/\\\\.]|$)',
                message: 'Renderer tests must not import persistence schema modules directly.',
              },
            ],
          },
        ],
      },
    },
    {
      files: ['apps/desktop/src/{main,preload,utility,diagnostics}/**/*.ts'],
      env: { node: true },
      rules: {
        'unicorn/require-post-message-target-origin': 'off',
      },
    },
    {
      files: [
        'apps/desktop/src/{main,preload,utility,diagnostics,shared}/**/*.{ts,tsx,mts,cts}',
        'packages/{contracts,agent-runtime}/src/**/*.{ts,tsx,mts,cts}',
      ],
      env: { node: true },
      rules: {
        'no-restricted-imports': [
          'error',
          {
            patterns: [
              {
                group: [
                  '@pact/persistence/schema',
                  '@pact/persistence/schema/**',
                  'drizzle-orm',
                  'drizzle-orm/**',
                ],
                message:
                  'Single-writer boundary: production code outside @pact/persistence must access SQLite tables through Repository owners, never raw Drizzle table handles, drizzle-orm, or schema modules.',
              },
              {
                regex:
                  '(^|/|\\\\)(packages[/\\\\])?persistence[/\\\\](src|dist)[/\\\\]schema([/\\\\.]|$)',
                message:
                  'Single-writer boundary: production code outside @pact/persistence must access SQLite tables through Repository owners, never raw Drizzle table handles or schema modules.',
              },
              {
                regex: '\\.test-support(\\.(js|ts|mjs|cjs))?$',
                message: 'Production source files must not import *.test-support helper modules.',
              },
            ],
          },
        ],
      },
    },
    {
      files: [
        'apps/desktop/src/{main,preload,diagnostics,shared}/**/*.{ts,tsx,mts,cts}',
        'packages/{contracts,agent-runtime}/src/**/*.{ts,tsx,mts,cts}',
      ],
      env: { node: true },
      rules: {
        'no-restricted-imports': [
          'error',
          {
            patterns: [
              {
                group: [
                  '@pact/persistence',
                  '@pact/persistence/**',
                  'better-sqlite3',
                  'node:sqlite',
                  'sqlite',
                  'drizzle-orm',
                  'drizzle-orm/**',
                ],
                message:
                  'Process boundary: only Utility owns @pact/persistence and SQLite access; Main, Preload, Diagnostics, Shared, Contracts, and Agent Runtime must never import @pact/persistence or SQLite drivers.',
              },
              {
                regex: '(^|/|\\\\)(packages[/\\\\])?persistence([/\\\\]|$)',
                message: 'Process boundary: only Utility owns @pact/persistence and SQLite access.',
              },
              {
                regex: '\\.test-support(\\.(js|ts|mjs|cjs))?$',
                message: 'Production source files must not import *.test-support helper modules.',
              },
            ],
          },
        ],
      },
    },
    {
      files: ['apps/desktop/src/renderer/src/main.tsx'],
      rules: {
        'import/no-unassigned-import': 'off',
      },
    },
    {
      files: ['**/*.{test,spec}.{ts,tsx}', 'packages/test-fixtures/**'],
      env: { node: true },
      rules: {
        'typescript/no-explicit-any': 'off',
      },
    },
    {
      files: [
        'apps/desktop/src/{main,preload,utility}/**/*.{test,spec}.ts',
        'apps/desktop/src/{main,preload,utility}/**/*.test-support.ts',
      ],
      rules: {
        'no-restricted-imports': 'off',
      },
    },
    {
      files: ['**/*.deterministic.test.ts', 'packages/agent-runtime/**/*.test.ts'],
      rules: {
        'pact/no-real-time-wait-in-deterministic-tests': 'error',
      },
    },
  ],
})
