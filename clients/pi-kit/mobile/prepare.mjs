// Apply to a disposable Pi Kit checkout. Only the optional fixture needs the NDK output.
import { execFileSync } from 'node:child_process';
import { createHash, X509Certificate } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const pin = '3eca54c859bb0b4de4f381ce4ccb8cc271a1182d';
const app = 'apps/remote-client/android/app';
const main = app + '/src/main';
const debug = app + '/src/debug';
const entry = 'libs/remote-access/feature-entry/src/lib/native-remote-entry.ts';
const index = 'apps/remote-client/src/index.html';
const icons = ['ic_launcher', 'ic_launcher_round'];
const normalize = (text) => text.replaceAll('\r\n', '\n');

function logo() {
  const svg = readFileSync(new URL('../brand/gorombo.svg', import.meta.url));
  if (createHash('sha256').update(svg).digest('hex') !==
      '8009a3f8583b4ffb5ea727593a04658e6c678fdceaa3c23bf5115b8b5712f02d')
    throw Error('Unexpected Gorombo logo source');
  return Buffer.from(svg.toString().split('data:image/png;base64,')[1].split('"')[0].replaceAll('&#10;', ''), 'base64');
}

export async function prepare(root, library, git, sharp, certificate) {
  if (git('rev-parse', 'HEAD').trim() !== pin) throw Error('Expected Pi Kit 1.1.0');
  const file = (path) => join(root, path);
  const fixture = debug + '/java/ai/soverius/pikit/remote/SimOnePilot.java';
  const native = debug + '/jniLibs/x86_64/libsimnet.so';
  const manifest = debug + '/AndroidManifest.xml';
  const trust = debug + '/res/xml/pilot_trust.xml';
  const leaf = debug + '/res/raw/pilot_leaf.der';
  if (certificate && !library) throw Error('Workbench certificate requires the debug transport');
  if (!certificate && [trust, leaf].some((path) => existsSync(file(path)))) throw Error('Use a fresh checkout without pilot TLS');
  if (existsSync(file(debug + '/SimOnePilot.applied')) ||
      (!library && [fixture, native, manifest].some((path) => existsSync(file(path)))))
    throw Error('Use a fresh checkout without pilot files');

  // Preflight against HEAD before writing. Accept only pristine or already branded inputs.
  const changes = new Map();
  function stage(path, transform, branded) {
    const source = normalize(git('show', 'HEAD:' + path));
    const current = normalize(readFileSync(file(path), 'utf8'));
    const next = transform(source);
    if (next === source || (current !== source && current !== next && current !== branded?.(source)))
      throw Error('Unexpected source in ' + path);
    changes.set(path, next);
  }
  const dirty = git('diff', '--name-only', 'HEAD', '--', main + '/java', main + '/AndroidManifest.xml',
    'apps/remote-client/src/app', 'libs/remote-access', ':(exclude)' + entry).trim();
  if (dirty) throw Error('Expected pristine Pi Kit source in ' + dirty);

  const png = logo();
  sharp ??= createRequire(file('package.json'))('sharp');
  const mark = await sharp(png).resize(256, 256).png().toBuffer();
  const brandApp = (s) => s.replace('applicationId "ai.soverius.pikit.remote"', 'applicationId "com.gorombo.simone.pilot"');
  // This is the existing Capacitor WebKit dependency, exposed only to src/debug.
  stage(app + '/build.gradle', (s) => brandApp(s) +
    (library ? '\ndependencies { debugImplementation "androidx.webkit:webkit:$androidxWebkitVersion" }\n' : ''), brandApp);
  stage(main + '/res/values/strings.xml', (s) => s.replaceAll('pi-kit Remote', 'SIM-ONE Alpha'));
  stage(entry, (s) => s.replace('src="brand/mark-gold.svg"', 'src="data:image/png;base64,' + mark.toString('base64') + '"')
    .replace("{{ 'cloud.common.remoteApp' | transloco }}", 'SIM-ONE Alpha'));
  if (existsSync(file(index))) stage(index, (s) => s.replace('<title>pi-kit Cloud</title>', '<title>SIM-ONE Alpha</title>'));
  for (const icon of icons) {
    stage(main + '/res/mipmap-anydpi-v26/' + icon + '.xml',
      (s) => s.replaceAll('@drawable/pi_kit_mark', '@drawable/gorombo'));
  }

  if (library) {
    const header = readFileSync(library).subarray(0, 20);
    if (header.toString('hex', 0, 6) !== '7f454c460201' || header.readUInt16LE(18) !== 62)
      throw Error('Expected x86_64 Android library');
    if (certificate) {
      const cert = new X509Certificate(readFileSync(certificate));
      if (cert.checkHost('simone.fixture.ts.net') !== 'simone.fixture.ts.net' ||
          Date.parse(cert.validTo) <= Date.now() || Date.parse(cert.validFrom) > Date.now())
        throw Error('Unexpected or expired pilot certificate');
      changes.set(leaf, cert.raw);
      changes.set(trust, `<network-security-config>
  <domain-config cleartextTrafficPermitted="false">
    <domain includeSubdomains="false">simone.fixture.ts.net</domain>
    <trust-anchors><certificates src="@raw/pilot_leaf" /></trust-anchors>
  </domain-config>
</network-security-config>
`);
    }
    const policy = certificate ? ' android:networkSecurityConfig="@xml/pilot_trust"' : '';
    changes.set(manifest, `<manifest xmlns:android="http://schemas.android.com/apk/res/android">
    <application android:name="ai.soverius.pikit.remote.SimOnePilot"${policy} />
</manifest>
`);
    changes.set(fixture, readFileSync(new URL('SimOnePilot.java', import.meta.url), 'utf8'));
    for (const path of [manifest, fixture]) {
      if (existsSync(file(path)) && normalize(readFileSync(file(path), 'utf8')) !== normalize(changes.get(path)))
        throw Error('Unexpected debug source in ' + path);
    }
    mkdirSync(dirname(file(native)), { recursive: true });
    copyFileSync(library, file(native));
  }
  for (const [path, value] of changes) {
    mkdirSync(dirname(file(path)), { recursive: true });
    writeFileSync(file(path), value);
  }
  for (const [density, size] of Object.entries({ mdpi: 48, hdpi: 72, xhdpi: 96, xxhdpi: 144, xxxhdpi: 192 })) {
    for (const icon of icons) {
      await sharp(png).resize(size, size).toFile(file(main + '/res/mipmap-' + density + '/' + icon + '.png'));
    }
  }
  await sharp(png).resize(164, 164)
    .extend({ top: 46, bottom: 46, left: 46, right: 46, background: '#00000000' })
    .toFile(file(main + '/res/drawable/gorombo.png'));
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const root = resolve(process.argv[2]);
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
  await prepare(root, process.argv[3], git, undefined, process.argv[4]);
}
