import { randomUUID } from 'node:crypto';
import { lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { validateGoromboConfig } from '../../../src/core/config/gorombo-config.js';
import { allModelCards } from '../../../src/core/models/catalog.js';
import { createModelRegistry, publicChatCards } from '../../../src/core/models/registry.js';

export function listChatModels(includePrivate = false): void {
  const cards = includePrivate
    ? allModelCards.filter(card => card.enabled && card.roles.includes('agentic-chat'))
    : publicChatCards();
  for (const card of cards) {
    const keys = card.env?.apiKey;
    const setup = [Array.isArray(keys) ? keys.join(' or ') : keys, card.env?.baseUrl]
      .filter(Boolean).join(', ');
    console.log([card.key, card.displayName, setup].filter(Boolean).join('\t'));
  }
}

// The owner can configure credentials separately. Validate the card keys
// without probing a provider or changing the active attempt.
export function selectChatModel(
  path: string,
  primary: string,
  options: { backup?: string; clearBackup?: boolean },
): void {
  if (!lstatSync(path).isFile()) throw new Error('Choose a regular gorombo.config.json file.');
  const original = readFileSync(path, 'utf8');
  const raw = JSON.parse(original);
  const current = validateGoromboConfig(raw, path);
  const backup = options.clearBackup ? undefined : options.backup ?? current.models.backup;
  const models = { primary, ...(backup === undefined ? {} : { backup }) };
  const registry = createModelRegistry({}, undefined, { config: { ...current, models } });
  raw.models.primary = registry.selectedModelCard.key;
  if (registry.backupModelCard) raw.models.backup = registry.backupModelCard.key;
  else delete raw.models.backup;

  // Serialize CLI writers and retain the previous file on validation or write failure.
  const lock = `${path}.selection-lock`;
  const temporary = `${path}.tmp-${randomUUID()}`;
  writeFileSync(lock, '', { flag: 'wx', mode: 0o600 });
  try {
    writeFileSync(temporary, JSON.stringify(raw, null, 2) + '\n', { mode: 0o600, flag: 'wx', flush: true });
    if (!lstatSync(path).isFile() || readFileSync(path, 'utf8') !== original) {
      throw new Error('The owner settings changed during selection. Review them before trying again.');
    }
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
    rmSync(lock);
  }
}
