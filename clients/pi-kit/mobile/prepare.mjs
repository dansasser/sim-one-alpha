// Apply only to a disposable, pinned Pi Kit development checkout.
import { readFileSync, writeFileSync, copyFileSync, mkdirSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';

const root = resolve(process.argv[2]);
if (
  execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim() !==
  '3eca54c859bb0b4de4f381ce4ccb8cc271a1182d'
)
  throw Error('Expected Pi Kit 1.1.0');
const app = join(root, 'apps/remote-client/android/app');
const main = join(app, 'src/main');
const java = join(main, 'java/ai/soverius/pikit/remote');
const debug = join(app, 'src/debug');
const lib = join(debug, 'jniLibs/x86_64');
const entry = join(root, 'libs/remote-access/feature-entry/src/lib/native-remote-entry.ts');
const page = join(root, 'apps/remote-client/src/app/pages/sign-in-page.ts');
const gradle = join(app, 'build.gradle');
const activity = join(java, 'MainActivity.java');
const mark = join(main, 'res/values/strings.xml');
const id = 'com.gorombo.simone.pilot';
function edit(file, before, after) {
  const source = readFileSync(file, 'utf8').replaceAll('\r\n', '\n');
  if (!source.match(before)) throw Error('Pi Kit source mismatch in ' + file);
  writeFileSync(file, source.replace(before, after));
}
if (!existsSync(join(debug, 'SimOnePilot.applied'))) {
  edit(
    gradle,
    /applicationId "ai.soverius.pikit.remote"/,
    'applicationId "' + id + '"\n        minSdkVersion 26',
  );
  edit(gradle, /minSdkVersion rootProject.ext.minSdkVersion/, '');
  edit(mark, /pi-kit Remote/g, 'SIM-ONE Alpha');
  edit(activity, /registerPlugin\(DirectRemotePlugin.class\);/, 'registerPlugin(SimOnePilot.class);');
  edit(
    join(main, 'AndroidManifest.xml'),
    /<intent-filter>\s+<action android:name="android.intent.action.VIEW"[^]*?<\/intent-filter>/,
    '',
  );
  edit(entry, /\{\{ 'cloud.common.remoteApp' \| transloco \}\}/, 'SIM-ONE Alpha');
  edit(
    entry,
    /<img src="brand\/mark-gold.svg"/,
    '<img src="data:image/png;base64,' +
      readFileSync(join(root, 'apps/renderer/public/gorombo.png')).toString('base64') +
      '"',
  );
  edit(
    entry,
    /<div class="welcome-bar-actions">[^]*?<\/header>/,
    '<div class="welcome-bar-actions"><button type="button" class="btn btn-ghost" aria-label="App lock" (click)="appLockOpen.set(true)"><pk-icon name="lock" /></button></div> } </header>',
  );
  edit(
    entry,
    /<div class="welcome-stage">[^]*?@if \(appLockOpen\(\)\)/,
    `<div class="welcome-stage"><div class="welcome-intro">
   <h2>Connect to your desktop</h2>
   <p>Read one shared session over a private connection.</p>
  </div></div>
  <div class="welcome-actions"><ng-content /></div></div>
  }</div>}
  @if (appLockOpen())`,
  );
  edit(entry, /MobileAppLockSettings, MobileTour, PkIcon/, 'MobileAppLockSettings, PkIcon');
  edit(entry, /import \{ MobileTour \}.*\n/, '');
  edit(
    page,
    /import \{ Component, inject \}/,
    `import { registerPlugin } from '@capacitor/core';
import { Component, inject, signal }`,
  );
  edit(
    page,
    /export class SignInPage \{/,
    `export class SignInPage {
  protected readonly result = signal('');
  protected async enroll() {
    this.result.set('Connecting to the test desktop…');
    try {
      const pilot = registerPlugin<{enroll():Promise<{status:string}>}>('SimOnePilot');
      this.result.set((await pilot.enroll()).status);
    } catch (err) {
      this.result.set(err instanceof Error ? err.message : 'Connection failed');
    }
  }`,
  );
  edit(
    page.replace('.ts', '.html'),
    /@if \(access.expired\(\)\)/,
    `<p role="status">{{ result() || 'Isolated Android test' }}</p>
    <button class="btn btn-primary entry-action" type="button" [disabled]="result()" (click)="enroll()">
      <pk-icon name="monitor" /> Connect SIM-ONE
    </button>
    @if (access.expired())`,
  );
  for (const name of ['ic_launcher', 'ic_launcher_round']) {
    edit(join(main, 'res/mipmap-anydpi-v26', name + '.xml'), /@drawable\/pi_kit_mark/g, '@drawable/gorombo');
  }
  mkdirSync(lib, { recursive: true });
  writeFileSync(join(debug, 'SimOnePilot.applied'), 'debug emulator only\n');
}
mkdirSync(join(debug, 'java'), { recursive: true });
copyFileSync(new URL('SimOnePilot.java', import.meta.url), join(debug, 'java/SimOnePilot.java'));
copyFileSync(process.argv[3], join(lib, 'libsimnet.so'));
const sharp = createRequire(join(root, 'package.json'))('sharp');
for (const [density, size] of Object.entries({ mdpi: 48, hdpi: 72, xhdpi: 96, xxhdpi: 144, xxxhdpi: 192 })) {
  for (const file of ['ic_launcher', 'ic_launcher_round']) {
    await sharp(join(root, 'apps/renderer/public/gorombo.png'))
      .resize(size, size)
      .toFile(join(main, 'res/mipmap-' + density, file + '.png'));
  }
}

await sharp(join(root, 'apps/renderer/public/gorombo.png'))
  .resize(164, 164)
  .extend({ top: 46, bottom: 46, left: 46, right: 46, background: '#00000000' })
  .toFile(join(main, 'res/drawable/gorombo.png'));

const index = join(root, 'apps/remote-client/src/index.html');
if (!readFileSync(index, 'utf8').includes('<title>SIM-ONE Alpha</title>')) {
  edit(index, /<title>pi-kit Cloud<\/title>/, '<title>SIM-ONE Alpha</title>');
}
