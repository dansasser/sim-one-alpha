// A single native app launch. The WSL test parent retains all gateway and provider secrets.
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { profile } from './profile.mjs';

const pi = resolve(process.argv[2]);
const out = resolve(process.argv[3]);
const { _electron } = createRequire(join(pi, 'package.json'))('playwright');
const { gateway, grant, marker, step, remember } = JSON.parse(readFileSync(0, 'utf8'));
const project = join(out, 'SIM-ONE');
mkdirSync(project, { recursive: true });
const options = profile(pi, gateway, grant, project, true);
const errors = [];
let app, page;
try {
  app = await _electron.launch({
    cwd: pi,
    args: [options.entry],
    timeout: 55000,
    env: options.env,
    chromiumSandbox: true,
  });
  let splashChecked = false;
  for (let i = 0; i < 350; i++) {
    const splash = app.windows().find((w) => w.url().includes('splash.html'));
    if (splash && !splashChecked) {
      await splash.locator('img.mark').evaluate((img) => img.decode());
      assert.equal(await splash.locator('.name').innerText(), 'SIM-ONE Alpha');
      assert.doesNotMatch(await splash.locator('body').innerText(), /pi-kit|πk|soverius/i);
      await splash.screenshot({path: join(out, 'splash-' + step + '.png')});
      splashChecked = true;
    }
    page = app
      .windows()
      .find((w) => w.url().startsWith('app://pi-kit/') && !w.url().includes('__ui-storage'));
    if (page) break;
    await delay(150);
  }
  assert.ok(page, 'Missing Electron workbench');
  page.setDefaultTimeout(18000);
  page.on('pageerror', (e) => errors.push(e.message.slice(0, 130)));
  page.on('response', (r) => {
    if (r.status() >= 400) console.log('HTTP', r.status(), new URL(r.url()).pathname.slice(0, 100));
  });
  await page.locator('pk-root .pk-shell').waitFor();
  const identity = await app.evaluate(({ app, BrowserWindow }) => ({
    version: process.versions.electron,
    platform: process.platform,
    product: app.getName(),
    window: BrowserWindow.getAllWindows().some(
      (w) => w.webContents.getURL().startsWith('app://pi-kit/') && w.isVisible(),
    ),
  }));
  console.log('Native window', identity);
  assert.ok(identity.version && identity.window);
  assert.ok(splashChecked, 'Missing native splash');
  identity.splash = splashChecked;
  const item = page.locator('.pk-thread').filter({ hasText: 'SIM-ONE' }).first();
  await page.getByRole('button', { name: 'Trust once', exact: true }).click();
  await page.locator('pk-trust-dialog dialog').waitFor({ state: 'detached' });
  await item.click();
  const box = page
    .locator(
      'pk-composer textarea:visible, textarea[aria-label*="Message"]:visible, [contenteditable="true"][role=textbox]:visible',
    )
    .first();
  console.log('Selected SIM-ONE');
  await box.waitFor();
  if (step === 2) await page.getByText(marker, { exact: true }).first().waitFor();
  console.log('Checking identity');
  assert.equal(identity.product, 'SIM-ONE Alpha');
  identity.title = await page.title();
  assert.match(identity.title, /SIM-ONE Alpha/);
  const logo = page.locator('pk-logo img:visible').first();
  await logo.waitFor();
  assert.ok(await logo.evaluate((img) => img.complete && img.naturalWidth === 256));
  const chrome = await page.evaluate(() => [
    document.title,
    document.body.innerText,
    ...Array.from(document.querySelectorAll('[title],[aria-label],[alt],[placeholder]'))
      .filter((node) => node.getClientRects().length)
      .flatMap((node) => ['title', 'aria-label', 'alt', 'placeholder'].map((k) => node.getAttribute(k) || '')),
  ]);
  for (const text of chrome) assert.doesNotMatch(text, /\b(?:p[iy][ -]?kit|soverius)\b|π\s*k/i);
  identity.brand = 'Gorombo';
  console.log('Composer ready');
  const answer = step === 1 ? marker : 'RECALL-' + marker;
  await page
    .getByText(/SIM-ONE · Astra on Gorombo Connect Brain/)
    .filter({ visible: true })
    .first()
    .waitFor();
  await box.fill(
    step === 1
      ? remember
        ? 'Remember the label ' + marker + '. Reply with that label alone.'
        : 'For this conversation only, reply with exactly ' + marker + '. Do not use tools.'
      : 'From our conversation, return my earlier label prefixed with RECALL- and no other text. Do not use tools.',
  );
  await page.getByTestId('send').filter({ visible: true }).first().click();
  console.log('Sent through native composer');
  await page.getByText(answer, { exact: true }).last().waitFor({ timeout: 90000 });
  await page
    .getByText(/SIM-ONE · Astra on Gorombo Connect Brain/)
    .first()
    .waitFor();
  await delay(650);
  await page.screenshot({ path: join(out, 'native-' + step + '.png') });
  if (step === 2) {
    const title = await item.innerText();
    const name = title.match(/SIM-ONE · [a-zA-Z0-9-]+/)?.[0];
    assert.ok(name);
    await page.getByTestId('new-thread').first().click();
    await page.locator('.pk-thread').filter({ hasText: 'SIM-ONE' }).nth(1).waitFor();
    await page.getByText(answer, { exact: true }).last().waitFor({ state: 'hidden' });
    await page.locator('.pk-thread').filter({ hasText: name }).first().click();
    await page.getByText(answer, { exact: true }).last().waitFor();
    console.log('Independent session and reselection verified');
  }
  const cache = new DatabaseSync(join(options.home, 'data', 'pi-kit.sqlite'), { readOnly: true });
  for (const table of ['threads', 'runs', 'thread_events']) {
    assert.equal(
      cache.prepare('SELECT COUNT(*) AS n FROM ' + table).get().n,
      0,
      'Unexpected native ' + table,
    );
  }
  cache.close();
  assert.deepEqual(errors, []);
  writeFileSync(
    join(out, 'verified-' + step + '.json'),
    JSON.stringify({
      ...identity,
      step,
      exactReply: true,
      nativeRuns: 0,
      nativeThreads: 0,
      nativeEvents: 0,
      sessionSwitch: step === 2,
    }),
  );
  console.log('Verified native reply', step);
} catch (e) {
  if (page) {
    await page.screenshot({ path: join(out, 'failed.png'), timeout: 4000 }).catch(() => {});
    console.log(
      'Surface',
      (
        await page
          .locator('body')
          .innerText({ timeout: 2500 })
          .catch(() => '')
      ).slice(-450),
      errors,
    );
  }
  console.error(String(e).slice(0, 350));
  process.exitCode = 1;
} finally {
  options.detach();
  await app?.close().catch(() => {});
  console.log('Profile', options.home);
}
