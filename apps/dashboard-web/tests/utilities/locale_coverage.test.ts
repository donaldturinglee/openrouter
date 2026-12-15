import {globSync, readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import ts from 'typescript';
import {expect, it} from 'vitest';

import {FRONTEND_LOCALE_BUNDLES} from '@/i18n/locales';

it('includes Chinese translations for static UI, navigation and settings keys', () => {
  const root = resolve(import.meta.dirname, '../../src');
  const zh = FRONTEND_LOCALE_BUNDLES['zh-CN'];
  const missing = new Set<string>();
  const files = globSync('**/*.{ts,tsx}', {cwd: root});
  expect(files).toContain('i18n/locales.ts');

  function check(node: ts.Node | undefined) {
    if (node && ts.isStringLiteralLike(node) && !Object.hasOwn(zh, node.text)) {
      missing.add(node.text);
    }
  }

  for (const file of files) {
    const text = readFileSync(resolve(root, file), 'utf8');
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest);
    function visit(node: ts.Node) {
      if (
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === 't'
      ) {
        check(node.arguments[0]);
      }
      if (ts.isPropertyAssignment(node) && ts.isIdentifier(node.name)) {
        const name = node.name.text;
        if (
          name === 'labelKey' ||
          name === 'groupKey' ||
          (file.endsWith('settingsRegistry.ts') &&
            ['title', 'description', 'label'].includes(name))
        ) {
          check(node.initializer);
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
  expect([...missing]).toEqual([]);
});
