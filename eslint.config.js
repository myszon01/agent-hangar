import { builtinModules } from 'node:module';
import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['dist/**', 'node_modules/**', 'coverage/**'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    languageOptions: {
      globals: { process: 'readonly', console: 'readonly' },
    },
    rules: {
      '@typescript-eslint/consistent-type-imports': 'error',
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
      eqeqeq: ['error', 'always'],
      'no-console': ['error', { allow: ['error'] }],
    },
  },
  // Module boundaries (docs/architecture.md, section 12).
  {
    files: ['src/protocol/**'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: builtinModules.map((name) => ({ name, message: 'src/protocol must stay free of Node APIs.' })),
          patterns: [
            { group: ['node:*'], message: 'src/protocol must stay free of Node APIs.' },
            { group: ['../*'], message: 'src/protocol must stay self-contained.' },
          ],
        },
      ],
      'no-restricted-properties': [
        'error',
        ...['process', 'Buffer', 'require', 'global', 'setImmediate', 'eval', 'Function'].map((property) => ({
          object: 'globalThis',
          property,
          message: 'src/protocol must stay free of Node APIs.',
        })),
      ],
      'no-eval': 'error',
      'no-new-func': 'error',
      'no-restricted-syntax': [
        'error',
        { selector: 'ImportExpression', message: 'No dynamic imports in src/protocol: it must stay free of Node APIs.' },
      ],
      'no-restricted-globals': [
        'error',
        ...['process', 'Buffer', 'require', 'module', '__dirname', '__filename', 'global', 'setImmediate', 'eval'].map((name) => ({
          name,
          message: 'src/protocol must stay free of Node APIs (it is shared with the dashboard).',
        })),
      ],
    },
  },
  {
    files: ['src/cli/notify.ts', 'src/agents/claude-statusline.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['../coordinator/*', '../host/*', '../agents/*', '../packs/*', 'ws', 'node-pty'],
              message: 'notify must start fast: only node: built-ins, protocol and platform.',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['src/host/**'],
    rules: {
      'no-restricted-imports': [
        'error',
        { patterns: [{ group: ['../coordinator/*', '../agents/*', '../packs/*'], message: 'The session host knows nothing about the coordinator or agents.' }] },
      ],
    },
  },
  {
    files: ['src/cli/main.ts', 'test/**'],
    rules: { 'no-console': 'off' },
  },
  {
    files: ['scripts/**/*.mjs'],
    languageOptions: { globals: { URL: 'readonly', console: 'readonly', process: 'readonly', setTimeout: 'readonly', fetch: 'readonly' } },
    rules: { 'no-console': 'off' },
  },
  // Throwaway spike scripts (docs/spikes/): plain Node, not shipped.
  {
    files: ['spikes/**/*.{mjs,cjs}'],
    languageOptions: {
      globals: { URL: 'readonly', console: 'readonly', process: 'readonly', setTimeout: 'readonly', clearTimeout: 'readonly', setInterval: 'readonly', performance: 'readonly' },
    },
    rules: { 'no-console': 'off', 'no-control-regex': 'off' },
  },
  {
    files: ['spikes/**/*.cjs'],
    languageOptions: { sourceType: 'commonjs', globals: { require: 'readonly' } },
    rules: { '@typescript-eslint/no-require-imports': 'off' },
  },
);
