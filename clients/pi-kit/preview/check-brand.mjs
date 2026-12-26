import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
const root = resolve(process.argv[2]);
const read = (f) => readFileSync(join(root, f), 'utf8').replaceAll('\r\n', '\n');
const old = /p[iy][ -]?kit|soverius|π\s*k/i;
const splash = read('dist/apps/desktop/splash.html');
assert.match(splash, /<title>SIM-ONE Alpha<\/title>/);
assert.match(splash, /class="name">SIM-ONE Alpha</);
assert.match(splash, /class="credit">Gorombo</);
// Check the original markup. Inspect each span separately so a comment
// cannot splice two fragments into different markup during validation.
for (const span of splash.split(/<!--[\s\S]*?-->|\/\*[\s\S]*?\*\//g)) {
  assert.doesNotMatch(span, old);
}
const renderer = 'dist/apps/renderer/browser/';
assert.match(read(renderer + 'index.html'), /<title>SIM-ONE Alpha<\/title>/);
assert.equal(read(renderer + 'THIRD-PARTY-NOTICES.txt'), read('LICENSE'));
for (const [input, output] of [
  ['apps/desktop/build/icon.png', 'dist/apps/desktop/icon.png'],
  ['apps/renderer/public/gorombo.png', renderer + 'gorombo.png'],
  ['apps/renderer/public/favicon.ico', renderer + 'favicon.ico'],
])
  assert.deepEqual(readFileSync(join(root, input)), readFileSync(join(root, output)));
const locales = 'libs/shared/i18n/src/lib/translations';
let files = 0;
for (const file of readdirSync(join(root, locales), { recursive: true }).filter((f) => f.endsWith('.json'))) {
  JSON.parse(read(join(locales, file)), (key, text) => {
    // A real service hostname for the separate remote client must not be renamed.
    if (typeof text === 'string' && !(key === 'hostedAddress' && text === 'cloud.pi-kit.dev')) {
      assert.doesNotMatch(text, old, file + ' ' + key);
    }
    return text;
  });
  files++;
}
assert.ok(files > 0);
console.log('Verified startup, notice, icons and ' + files + ' translation files.');
