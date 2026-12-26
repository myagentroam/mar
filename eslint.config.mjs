import testSize from './eslint.test-size.mjs';
import eslint from '@eslint/js';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: [
      '**/dist/**',
      'mar-agent/vendor/quickjs/runtime/emscripten-module.mjs',
      'mar-agent/vendor/quickjs/runtime/ffi.mjs',
      'mar-server/web/**',
      '**/node_modules/**',
      '**/.vitepress/cache/**',
      'data/**',
      '.mar/references/**',
      '.mar/temp-files/**',
      'playwright-report/**'
    ]
  },
  ...testSize,
  eslint.configs.recommended,
  ...tseslint.configs.recommended,
  {
    languageOptions: { globals: { ...globals.node, ...globals.browser } },
    rules: {
      'prefer-const': ['error', { ignoreReadBeforeAssign: true }],
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', ignoreRestSiblings: true }
      ]
    }
  },
  {
    files: ['**/src/**/*.{ts,tsx,js,mjs,cjs,mts,cts}', '**/bin/**/*.{ts,js,mjs,cjs}'],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector: [
            'MemberExpression[computed=false][property.name=/^(dev|ino)$/]',
            'MemberExpression[computed=true][property.value=/^(dev|ino)$/]',
            'MemberExpression[computed=true][property.type="TemplateLiteral"][property.expressions.length=0][property.quasis.0.value.cooked=/^(dev|ino)$/]',
            'ObjectPattern > Property[computed=false][key.name=/^(dev|ino)$/]',
            'ObjectPattern > Property[key.value=/^(dev|ino)$/]',
            'ObjectPattern > Property[computed=true][key.type="TemplateLiteral"][key.expressions.length=0][key.quasis.0.value.cooked=/^(dev|ino)$/]'
          ].join(', '),
          message: 'Do not use filesystem device or inode numbers as portable file identities.'
        }
      ]
    }
  },
  {
    files: ['**/*.cjs'],
    rules: { '@typescript-eslint/no-require-imports': 'off' }
  }
);
