import js from '@eslint/js';
import globals from 'globals';
import tseslint from 'typescript-eslint';
import pluginVue from 'eslint-plugin-vue';

export default [
  {
    ignores: ['dist/**', 'node_modules/**', 'playwright-report/**', 'test-results/**'],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  ...pluginVue.configs['flat/essential'],
  {
    files: ['**/*.{ts,mts,vue}'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      globals: {
        ...globals.browser,
        ...globals.es2024,
      },
      parserOptions: {
        parser: tseslint.parser,
      },
    },
    rules: {
      'no-undef': 'off',
      'no-redeclare': 'off',
      'no-control-regex': 'off',
      'no-useless-assignment': 'warn',
      'no-console': ['error', { allow: ['warn', 'error'] }],
      'vue/multi-word-component-names': 'off',
      'vue/no-v-html': 'error',
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/no-unused-vars': [
        'error',
        {
          argsIgnorePattern: '^_',
          varsIgnorePattern: '^_',
          caughtErrorsIgnorePattern: '^_',
        },
      ],
    },
  },
  {
    files: ['src/**/*.{ts,mts,vue}'],
    ignores: ['src/storage/browserStorage.ts'],
    rules: {
      'no-restricted-globals': [
        'error',
        {
          name: 'localStorage',
          message: '請透過 @/storage/browserStorage 單一擁有者讀寫 localStorage。',
        },
        {
          name: 'sessionStorage',
          message: '請透過 @/storage/browserStorage 單一擁有者讀寫 sessionStorage。',
        },
      ],
      'no-restricted-syntax': [
        'error',
        {
          selector: "MemberExpression[property.name='localStorage']",
          message: '請透過 @/storage/browserStorage 單一擁有者讀寫 localStorage。',
        },
        {
          selector: "MemberExpression[property.name='sessionStorage']",
          message: '請透過 @/storage/browserStorage 單一擁有者讀寫 sessionStorage。',
        },
      ],
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['@/features/*/*', '@/features/*/**'],
              message: '跨功能聚落僅允許透過公開契約 @/features/<capability>（index.ts）匯入。',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['src/features/**/*.vue'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: '@/db',
              message: 'Vue 元件禁止直接匯入 @/db，請改經由同聚落 ./owner.ts 存取。',
            },
            {
              name: '@/db/investmentDb',
              message: 'Vue 元件禁止直接匯入 @/db/investmentDb，請改經由同聚落 ./owner.ts 存取。',
            },
          ],
          patterns: [
            {
              group: ['@/features/*/*', '@/features/*/**'],
              message: '跨功能聚落僅允許透過公開契約 @/features/<capability>（index.ts）匯入。',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['worker/**/*.ts'],
    languageOptions: {
      globals: {
        ...globals.serviceworker,
        ...globals.es2024,
      },
    },
  },
  {
    files: ['tests/**/*.ts'],
    languageOptions: {
      globals: {
        ...globals.node,
        ...globals.browser,
        ...globals.es2024,
      },
    },
    rules: {
      '@typescript-eslint/no-explicit-any': 'warn',
      '@typescript-eslint/ban-ts-comment': 'off',
    },
  },
];
