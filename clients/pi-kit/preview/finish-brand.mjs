// Run in the isolated, version-pinned checkout. Preserve IPC, module, storage, command and theme identifiers.
import { readFileSync, writeFileSync, readdirSync, copyFileSync } from 'node:fs';
import { join } from 'node:path';

const name = 'SIM-ONE Alpha';
export function finishBrand(root) {
  function replace(file, pairs) {
    const path = join(root, file);
    let text = readFileSync(path, 'utf8');
    for (const [from, to] of pairs) {
      if (!text.includes(from) && !text.includes(to))
        throw Error('Review desktop copy in ' + file + ' for this revision.');
      text = text.replaceAll(from, to);
    }
    writeFileSync(path, text);
  }
  replace('apps/renderer/src/app/shell.store.ts', [
    ["threadLabel(translate, thread) : 'pi-kit'", "threadLabel(translate, thread) : 'SIM-ONE Alpha'"],
  ]);
  replace('apps/desktop/src/main.ts', [
    ['pi is ready. Opening…', 'Opening SIM-ONE Alpha…'],
    ['Updating pi-kit to', 'Updating SIM-ONE Alpha to'],
    ['the pi-kit service host stopped', 'The SIM-ONE Alpha service stopped.'],
    ['The pi-kit command is not part of this build.', 'The desktop command is unavailable in this build.'],
    ['is the pi-kit command of another install', 'is the desktop command of another install'],
    ['Built by ${PUBLISHER}.\\nIncludes Pi Kit by Soverius.AI GmbH (MIT).', 'SIM-ONE Alpha by ${PUBLISHER}.'],
  ]);
  replace('apps/desktop/src/microphone.ts', [
    ['so pi-kit cannot use it.', 'so SIM-ONE Alpha cannot use it.'],
    ['Microphone access is off for pi-kit.', 'Microphone access is off for SIM-ONE Alpha.'],
  ]);
  replace('apps/desktop/src/browser.ts', [['a pi-kit application page', 'a SIM-ONE Alpha application page']]);
  replace('apps/desktop/src/cloud-workspace-window.ts', [['pi-kit Cloud —', 'Cloud workspace —']]);
  replace('libs/update/feature-update/src/lib/update-toast.ts', [["app: 'pi-kit'", "app: 'SIM-ONE Alpha'"]]);
  const dialog = join(root, 'apps/desktop/src/database-reset.ts');
  writeFileSync(dialog, readFileSync(dialog, 'utf8').replace(/(?<!@)\bpi-kit\b/g, name));
  replace('libs/shared/service-host/src/service-host.ts', [
    ['Wait for pi-kit to finish starting', 'Wait for SIM-ONE Alpha to finish starting'],
    ['to start the pi-kit service host.', 'to start the SIM-ONE Alpha service host.'],
  ]);
  replace('libs/shared/service-host/src/cloud-link-store.ts', [
    ['This pi-kit installation', 'This installation'],
    ['Could not reach pi-kit Cloud.', 'Could not reach the cloud service.'],
  ]);
  copyFileSync(new URL('../brand/gorombo.ico', import.meta.url), join(root, 'apps/renderer/public/favicon.ico'));
  const translations = join(root, 'libs/shared/i18n/src/lib/translations');
  for (const dir of [translations, join(translations, 'cloud')]) {
    for (const file of readdirSync(dir).filter((f) => f.endsWith('.json'))) {
      const path = join(dir, file);
      const entries = JSON.parse(readFileSync(path, 'utf8'), (key, value) => {
        if (typeof value !== 'string') return value;
        if (key === 'builtBySoveriusAIGmbHADesktop') return 'SIM-ONE Alpha · Gorombo';
        if (key === 'command' && value.includes('pi-kit service')) return 'Background service';
        return value
          .replace(/@pi-kit\/meat-proxy/g, 'meat-proxy')
          .replace(/^pi-kit\/$/i, name + '/')
          .replace(/:pi-kit(?=[^\x00-\x7F])/gi, ': ' + name)
          .replace(/\bpi-kit Cloud\b/gi, 'Cloud')
          .replace(/\bpi-kit-secret\b/g, 'credential helper')
          .replace(/\bpi-kit-keybindings\.json\b/g, 'key bindings')
          .replace(/\bpi-kit(?=[A-Z])/, name + ' ')
          .replace(/\bpi-kitdatabasen/gi, name + '-databasen')
          .replace(/(?<![@/:])\bpi-kit(?!\.dev\b|\/)/gi, name);
      });
      writeFileSync(path, JSON.stringify(entries, null, 2) + '\n');
    }
  }
  copyFileSync(
    new URL('../PI-KIT-LICENSE.txt', import.meta.url),
    join(root, 'apps/renderer/public/THIRD-PARTY-NOTICES.txt'),
  );
}
