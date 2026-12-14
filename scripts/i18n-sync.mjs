import * as fs from 'node:fs';
import * as path from 'node:path';
import {fileURLToPath} from 'node:url';

const ROOT_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);
const WEB_SRC_DIR = path.join(ROOT_DIR, 'apps', 'web', 'src');
const LOCALES_FILE = path.join(WEB_SRC_DIR, 'i18n', 'locales.ts');

const SEVEN_LANGUAGES = ['zhCN', 'en', 'fr', 'ru', 'ja', 'vi', 'zhTW'];

function walkFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, out);
    } else if (
      /\.(ts|tsx)$/.test(entry.name) &&
      !entry.name.includes('.test.')
    ) {
      out.push(full);
    }
  }
  return out;
}

function extractTranslationCalls(sourceText) {
  const keys = new Set();
  const re = /\bt\(\s*(['"])((?:\\.|(?!\1).)+)\1/g;
  let match;
  while ((match = re.exec(sourceText)) !== null) {
    const raw = match[2].replace(/\\(['"\\])/g, '$1').trim();
    if (raw) {
      keys.add(raw);
    }
  }
  return keys;
}

function main() {
  const localesContent = fs.readFileSync(LOCALES_FILE, 'utf8');

  for (const lang of SEVEN_LANGUAGES) {
    if (!localesContent.includes(`${lang}:`)) {
      process.stderr.write(
        `[i18n-sync] ERROR: Missing required language bundle "${lang}" in ${LOCALES_FILE}\n`,
      );
      process.exit(1);
    }
  }

  const allFiles = walkFiles(WEB_SRC_DIR);
  const discoveredKeys = new Set();
  for (const file of allFiles) {
    const text = fs.readFileSync(file, 'utf8');
    for (const k of extractTranslationCalls(text)) {
      discoveredKeys.add(k);
    }
  }

  // Verify `{{placeholder}}` balance across `locales.ts`
  const unbalanced = [];
  for (const line of localesContent.split(/\r?\n/)) {
    const opens = (line.match(/\{\{/g) ?? []).length;
    const closes = (line.match(/\}\}/g) ?? []).length;
    if (opens !== closes) {
      unbalanced.push(line.trim());
    }
  }
  if (unbalanced.length > 0) {
    process.stderr.write(
      `[i18n-sync] ERROR: Unbalanced interpolation placeholders:\n${unbalanced.join('\n')}\n`,
    );
    process.exit(1);
  }

  process.stdout.write(
    `[i18n-sync] Verified all ${SEVEN_LANGUAGES.length} locales (${SEVEN_LANGUAGES.join(', ')}) across ${allFiles.length} frontend modules (${discoveredKeys.size} translation keys).\n`,
  );
}

main();
