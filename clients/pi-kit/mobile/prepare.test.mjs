import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { prepare } from './prepare.mjs';

test('branding keeps native pairing and isolates optional transport in debug', async (t) => {
  const root = mkdtempSync(join(import.meta.dirname, 'fixture-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const app = 'apps/remote-client/android/app';
  const main = app + '/src/main';
  const debug = app + '/src/debug';
  const entry = 'libs/remote-access/feature-entry/src/lib/native-remote-entry.ts';
  const sources = {
    [app + '/build.gradle']: 'applicationId "ai.soverius.pikit.remote"',
    [main + '/res/values/strings.xml']: 'pi-kit Remote',
    [entry]: `<img src="brand/mark-gold.svg">{{ 'cloud.common.remoteApp' | transloco }}<button (click)="openDirect()">Pair</button>`,
  };
  for (const icon of ['ic_launcher', 'ic_launcher_round']) {
    sources[main + '/res/mipmap-anydpi-v26/' + icon + '.xml'] = '@drawable/pi_kit_mark';
  }
  for (const [path, source] of Object.entries(sources)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), source);
  }
  const git = (cmd, ref) => {
    if (cmd === 'rev-parse') return '3eca54c859bb0b4de4f381ce4ccb8cc271a1182d';
    if (cmd === 'diff') return '';
    return sources[ref.slice(5)];
  };
  // Exercise source staging without installing the image processor or loading JNI.
  const sharp = () => ({
    resize() { return this; },
    png() { return this; },
    extend() { return this; },
    toBuffer() { return Buffer.from('mark'); },
    toFile() {},
  });
  const read = (path) => readFileSync(join(root, path), 'utf8');
  await prepare(root, undefined, git, sharp);
  assert(!existsSync(join(root, debug)));
  const branded = read(entry);
  assert.match(branded, /SIM-ONE Alpha<button \(click\)="openDirect\(\)">Pair/);
  assert.doesNotMatch(branded, /SimOnePilot|registerPlugin/);
  const library = join(root, 'header.so');
  const header = Buffer.alloc(20);
  header.write('7f454c460201', 'hex');
  header.writeUInt16LE(62, 18);
  writeFileSync(library, header);
  await prepare(root, library, git, sharp);
  assert.equal(read(entry), branded);
  assert.match(read(debug + '/AndroidManifest.xml'), /ai\.soverius\.pikit\.remote\.SimOnePilot/);
  const pilot = read(debug + '/java/ai/soverius/pikit/remote/SimOnePilot.java');
  assert.match(pilot, /extends Application/);
  assert.doesNotMatch(pilot, /Capacitor|PluginCall|new WebView|proceed\(/);
  assert.match(pilot, /ProxyController\.getInstance\(\)\.setProxyOverride/);
  assert.match(read(app + '/build.gradle'), /debugImplementation "androidx\.webkit:webkit:\$androidxWebkitVersion"/);
  assert(!existsSync(join(root, debug + '/res/xml/pilot_trust.xml')));
  assert.deepEqual(readFileSync(join(root, debug, 'jniLibs/x86_64/libsimnet.so')), header);
  await assert.rejects(prepare(root, undefined, git, sharp), /fresh checkout/);
});
