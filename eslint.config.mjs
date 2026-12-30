import js from '@eslint/js';
import eslintConfigPrettier from 'eslint-config-prettier/flat';
import pluginSecurity from 'eslint-plugin-security';
import { defineConfig } from 'eslint/config';
import tseslint from 'typescript-eslint';

const FORBIDDEN_PLAYWRIGHT_METHODS = new Set([
  'evaluate',
  'evaluateAll',
  'evaluateHandle',
  'waitForFunction',
  'waitForSelector',
  'waitForLoadState',
  'waitForURL',
  'waitForEvent',
  'waitForResponse',
  'waitForRequest',
  'goto',
  'reload',
  'setContent',
  'content',
  'count',
  'textContent',
  'innerText',
  'innerHTML',
  'getAttribute',
  'inputValue',
  'isVisible',
  'isHidden',
  'isEnabled',
  'isDisabled',
  'isChecked',
  'isEditable',
  'allTextContents',
  'allInnerTexts',
  'boundingBox',
  'click',
  'dblclick',
  'fill',
  'press',
  'selectOption',
  'setChecked',
  'check',
  'uncheck',
  'focus',
  'blur',
  'hover',
  'scrollIntoViewIfNeeded',
  'elementHandle',
  'elementHandles',
  'dispatchEvent',
  'screenshot',
  'pdf',
  'setInputFiles',
  'tap',
  'type',
  'clear',
  'dragTo',
  'ariaSnapshot',
  'all',
  'dispose',
]);

const PLAYWRIGHT_RECEIVER_TYPES = new Set([
  'Page',
  'Frame',
  'Locator',
  'ElementHandle',
  'JSHandle',
]);

function isPlaywrightReceiverType(tsType) {
  if (!tsType) {
    return false;
  }
  if (typeof tsType.isUnion === 'function' && tsType.isUnion()) {
    return tsType.types.some((member) => isPlaywrightReceiverType(member));
  }
  if (typeof tsType.isIntersection === 'function' && tsType.isIntersection()) {
    return tsType.types.some((member) => isPlaywrightReceiverType(member));
  }
  const symbol = tsType.getSymbol?.() ?? tsType.aliasSymbol;
  if (!symbol || !PLAYWRIGHT_RECEIVER_TYPES.has(symbol.getName())) {
    return false;
  }
  const declarations = symbol.getDeclarations?.() ?? [];
  return declarations.some((decl) => decl.getSourceFile().fileName.includes('playwright-core'));
}

const pageIoBoundaryPlugin = {
  rules: {
    'no-unbounded-playwright-calls': {
      meta: {
        type: 'problem',
        docs: {
          description:
            'Disallow direct Playwright Page/Frame/Locator/ElementHandle/JSHandle IPC calls outside src/sdk/page-io.ts.',
        },
        schema: [],
        messages: {
          forbidden:
            'Direct Playwright {{receiver}}.{{method}}() call is forbidden outside src/sdk/page-io.ts; use a bounded page-io helper.',
        },
      },
      create(context) {
        const services = context.sourceCode.parserServices;
        if (!services?.program || !services.esTreeNodeToTSNodeMap) {
          return {};
        }
        const checker = services.program.getTypeChecker();
        return {
          CallExpression(node) {
            if (node.callee.type !== 'MemberExpression' || node.callee.computed) {
              return;
            }
            const method = node.callee.property.name;
            if (!FORBIDDEN_PLAYWRIGHT_METHODS.has(method)) {
              return;
            }
            const tsObj = services.esTreeNodeToTSNodeMap.get(node.callee.object);
            const objType = checker.getTypeAtLocation(tsObj);
            if (!isPlaywrightReceiverType(objType)) {
              return;
            }
            const symbol = objType.getSymbol?.() ?? objType.aliasSymbol;
            const receiver = symbol ? symbol.getName() : 'Playwright';
            context.report({
              node,
              messageId: 'forbidden',
              data: { receiver, method },
            });
          },
        };
      },
    },
  },
};

export default defineConfig(
  // 1. Global ignores + base presets
  {
    ignores: ['dist/**', 'node_modules/**', '**/*.d.ts'],
  },
  js.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked,
  pluginSecurity.configs.recommended,

  // 2. Custom typed, security, and boundary rules
  {
    files: ['src/**/*.ts', 'test/**/*.ts', '*.ts'],
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/no-non-null-assertion': 'error',
      '@typescript-eslint/switch-exhaustiveness-check': 'error',
      '@typescript-eslint/consistent-type-definitions': ['error', 'interface'],
      '@typescript-eslint/no-unused-vars': [
        'error',
        {
          argsIgnorePattern: '^_',
          varsIgnorePattern: '^_',
          caughtErrorsIgnorePattern: '^_',
        },
      ],
      '@typescript-eslint/no-unused-expressions': ['error', { allowTaggedTemplates: true }],
      '@typescript-eslint/no-floating-promises': [
        'error',
        {
          allowForKnownSafeCalls: [
            {
              from: 'package',
              name: [
                'test',
                'describe',
                'it',
                'suite',
                'before',
                'after',
                'beforeEach',
                'afterEach',
              ],
              package: 'node:test',
            },
          ],
        },
      ],
      '@typescript-eslint/no-misused-promises': [
        'error',
        { checksVoidReturn: { attributes: false } },
      ],
      eqeqeq: ['error', 'always'],
      'no-else-return': ['error', { allowElseIf: false }],
      'max-depth': ['error', 4],
      'security/detect-object-injection': 'off',
      'security/detect-eval-with-expression': 'error',
      'security/detect-bidi-characters': 'error',
      'security/detect-invisible-characters': 'error',
      'security/detect-buffer-noassert': 'error',
      'security/detect-new-buffer': 'error',
      'security/detect-pseudoRandomBytes': 'error',
    },
  },
  // Enforce src/sdk -> src/server layering boundary.
  {
    files: ['src/sdk/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['../server/**', '**/server/**'],
              message: 'src/sdk/** must not import from src/server/**.',
            },
          ],
        },
      ],
    },
  },
  // Ban console output in library and route code; only server entrypoint logs directly.
  {
    files: ['src/**/*.ts'],
    ignores: ['src/server/index.ts'],
    rules: {
      'no-console': 'error',
    },
  },
  // Enforce bounded Playwright Page/Frame/Locator/ElementHandle access via src/sdk/page-io.ts.
  {
    files: ['src/**/*.ts'],
    ignores: ['src/sdk/page-io.ts'],
    plugins: {
      'page-io': pageIoBoundaryPlugin,
    },
    rules: {
      'page-io/no-unbounded-playwright-calls': 'error',
    },
  },

  // 3. Test tsconfig override + narrow test-only security heuristics
  {
    files: ['test/**/*.ts'],
    languageOptions: {
      parserOptions: {
        projectService: false,
        project: './tsconfig.test.json',
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      '@typescript-eslint/require-await': 'off',
      'security/detect-non-literal-fs-filename': 'off',
      'security/detect-child-process': 'off',
      'security/detect-non-literal-regexp': 'off',
      'security/detect-possible-timing-attacks': 'off',
    },
  },

  // 4. Disable type-checked rules for JS/config files (must follow custom typed rules)
  {
    files: ['**/*.js', '**/*.mjs', '**/*.cjs'],
    ...tseslint.configs.disableTypeChecked,
  },
  {
    files: ['scripts/**/*.mjs'],
    languageOptions: {
      globals: {
        console: 'readonly',
        process: 'readonly',
      },
    },
  },

  // 5. Prettier compatibility (must be last)
  eslintConfigPrettier,
);
