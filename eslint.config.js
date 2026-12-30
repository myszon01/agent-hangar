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
        { patterns: [{ group: ['../*', 'node:*'], message: 'src/protocol must stay self-contained and free of Node APIs.' }] },
      ],
    },
  },
  {
    files: ['src/cli/notify.ts'],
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
);
