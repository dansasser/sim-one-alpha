// A synthetic, disposable desktop profile only. No provider calls or screen control.
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';

async function waitFor(check, label) {
  for (let i = 0; i < 100; i++) {
    if (await check()) return;
    await delay(100);
  }
  throw Error('Timed out waiting for ' + label);
}

export async function checkPersistence(app, page, step, marker) {
  const child = page.locator('.pk-thread').filter({ hasText: marker }).first();
  await child.waitFor();
  await page.locator('.pk-thread').filter({ hasText: 'SIM-ONE' }).first().waitFor();
  const header = page.getByTestId('chat-header').locator('h1');
  if (step === 1) await child.click();
  await header.filter({ hasText: marker }).waitFor();
  await page.getByRole('button', { name: 'Settings', exact: true }).first().click();
  let settings;
  await waitFor(async () => {
    for (const p of app.windows()) {
      if (await p.locator('button[data-section="appearance"]').first().isVisible()) {
        settings = p;
        return true;
      }
    }
  }, 'Settings');
  settings.setDefaultTimeout(10000);
  async function tab(name) {
    await settings.locator('button[data-section="' + name + '"]').first().click();
    await settings.getByTestId('section-' + name).waitFor();
  }
  await tab('appearance');
  const theme = settings.locator('select[aria-labelledby="lbl-theme"]');
  await theme.waitFor();
  if (step > 1) await waitFor(async () => (await theme.inputValue()) === (step === 2 ? 'pi-light' : 'pi-dark'), 'saved appearance');
  if (step < 3) await theme.selectOption(step === 1 ? 'pi-light' : 'pi-dark');
  await tab('rooms');
  const rooms = settings.getByTestId('rooms-preview');
  const sandbox = settings.getByTestId('rooms-sandbox');
  await rooms.waitFor();
  if (step === 1) {
    await rooms.check();
    await sandbox.check();
  }
  await waitFor(async () => (await rooms.isChecked()) && (await sandbox.isChecked()), 'Rooms preferences');
  await tab('voice');
  await settings.locator('[data-testid="voice-model-state"].ok').waitFor();
  await tab('computer-use');
  const toggle = settings.getByTestId('computer-use-toggle');
  await toggle.waitFor();
  await waitFor(async () => (await toggle.isEnabled()) && (await toggle.isChecked()) === (step !== 2), 'saved Computer Use state');
  if (step < 3) {
    await toggle.setChecked(step === 2);
    await waitFor(async () => (await toggle.isEnabled()) && (await toggle.isChecked()) === (step === 2), 'updated Computer Use state');
  }
  await delay(650);
  console.log('Verified two chats, selection, theme, Rooms, sandbox, Whistle and Computer Use on launch', step);
}
