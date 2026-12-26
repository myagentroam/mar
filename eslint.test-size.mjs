import tseslint from 'typescript-eslint';

// Shared by product lint and the standalone test-source size check.
export default [
  { ignores: ['**/test/runs/**'] },
  {
    files: [
      '**/{test,tests}/**/*.{js,mjs,cjs,jsx,ts,tsx,mts,cts}',
      '**/*.{test,spec,cases}.{js,mjs,cjs,jsx,ts,tsx,mts,cts}'
    ],
    languageOptions: { parser: tseslint.parser },
    rules: { 'max-lines': ['error', 2000] }
  }
];
