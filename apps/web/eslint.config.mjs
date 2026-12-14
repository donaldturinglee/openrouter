import eslint from '@eslint/js';
import prettierConfig from 'eslint-config-prettier';
import prettier from 'eslint-plugin-prettier';
import reactHooks from 'eslint-plugin-react-hooks';
import reactRefresh from 'eslint-plugin-react-refresh';
import {defineConfig} from 'eslint/config';
import globals from 'globals';
import tseslint from 'typescript-eslint';

const INTL_CONSTRUCTORS = new Set([
  'Collator',
  'DateTimeFormat',
  'DisplayNames',
  'DurationFormat',
  'ListFormat',
  'Locale',
  'NumberFormat',
  'PluralRules',
  'RelativeTimeFormat',
  'Segmenter',
]);

const LOCALE_STRING_METHODS = new Set([
  'toLocaleString',
  'toLocaleDateString',
  'toLocaleTimeString',
]);

function isSafeIntlLocaleArg(node) {
  if (!node) return true;
  if (node.type === 'Identifier' && node.name === 'undefined') return true;
  // Pre-converted variable (`const intlLocale = toIntlLocale(language)`)
  if (node.type === 'Identifier' && node.name === 'intlLocale') return true;
  // Direct `toIntlLocale(...)` call
  if (
    node.type === 'CallExpression' &&
    node.callee.type === 'Identifier' &&
    node.callee.name === 'toIntlLocale'
  ) {
    return true;
  }
  // `toIntlLocale(...) ?? 'en'` fallback expression
  if (node.type === 'LogicalExpression' && isSafeIntlLocaleArg(node.left)) {
    return true;
  }
  return false;
}

/**
 * Custom ESLint plugin enforcing Cross-Phase Rule 4 (`ROADMAP.md:435, 448`):
 * Every interface-language value passed to `Intl.*` or `toLocale*String` MUST go through `toIntlLocale`.
 */
const openrouterI18nPlugin = {
  rules: {
    'require-to-intl-locale': {
      meta: {
        type: 'problem',
        docs: {
          description:
            'Require passing interface language codes through toIntlLocale() before Intl.* or toLocale*String()',
        },
        schema: [],
      },
      create(context) {
        return {
          NewExpression(node) {
            if (
              node.callee.type === 'MemberExpression' &&
              node.callee.object.type === 'Identifier' &&
              node.callee.object.name === 'Intl' &&
              node.callee.property.type === 'Identifier' &&
              INTL_CONSTRUCTORS.has(node.callee.property.name) &&
              node.arguments.length > 0 &&
              !isSafeIntlLocaleArg(node.arguments[0])
            ) {
              context.report({
                node: node.arguments[0],
                message:
                  'Pass interface language values through toIntlLocale(...) before calling Intl.* constructors.',
              });
            }
          },
          CallExpression(node) {
            if (
              node.callee.type === 'MemberExpression' &&
              node.callee.property.type === 'Identifier' &&
              LOCALE_STRING_METHODS.has(node.callee.property.name) &&
              node.arguments.length > 0 &&
              !isSafeIntlLocaleArg(node.arguments[0])
            ) {
              context.report({
                node: node.arguments[0],
                message:
                  'Pass interface language values through toIntlLocale(...) before calling toLocale*String().',
              });
            }
          },
        };
      },
    },
  },
};

// ESLint reads this file's default export.
export default defineConfig(
  {ignores: ['build', 'playwright-report', 'test-results', 'blob-report']},
  eslint.configs.recommended,
  tseslint.configs.recommended,
  reactHooks.configs.flat['recommended-latest'],
  reactRefresh.configs.vite,
  prettierConfig,
  {
    files: ['**/*.{ts,tsx}'],
    languageOptions: {
      ecmaVersion: 2023,
      globals: globals.browser,
    },
    plugins: {prettier, 'openrouter-i18n': openrouterI18nPlugin},
    rules: {
      eqeqeq: ['error', 'always'],
      'openrouter-i18n/require-to-intl-locale': 'error',
      // A binding that is unused on purpose starts with an underscore.
      '@typescript-eslint/no-unused-vars': [
        'error',
        {
          argsIgnorePattern: '^_',
          varsIgnorePattern: '^_',
          caughtErrorsIgnorePattern: '^_',
        },
      ],
      // Reports whatever Prettier would reformat.
      'prettier/prettier': 'error',
    },
  },
  {
    // The router module exports the function that builds its routes beside
    // its components, which fast refresh can't follow.
    files: ['src/router/**/*.tsx'],
    rules: {
      'react-refresh/only-export-components': 'off',
    },
  },
  {
    // These run in Node.js rather than in a browser.
    files: [
      'vite.config.ts',
      'playwright.config.ts',
      'tests/**/*.{ts,tsx}',
      'src/tests/**/*.{ts,tsx}',
      'e2e/**/*.ts',
    ],
    languageOptions: {
      globals: globals.node,
    },
  },
);
