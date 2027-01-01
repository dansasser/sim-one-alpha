// Exercise the real composer and check the pixels, application name and Flue history independently.
import { checkPersistence } from './persistence-check.mjs';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { writeFileSync } from 'node:fs';

const product = 'SIM-ONE Alpha';
const oldBrand = /\b(?:p[iy][\s-]?kit|soverius)\b|Ï€\s*k|\bpi is ready\b/i;
async function audit(page) {
  const labels = await page.evaluate(() => [
    document.title,
    document.body.innerText,
    ...Array.from(document.querySelectorAll('[title],[alt],[aria-label],[placeholder]'))
      .filter((el) => el.getClientRects().length > 0)
      .flatMap((el) => ['title', 'alt', 'aria-label', 'placeholder'].map((k) => el.getAttribute(k) || '')),
  ]);
  for (const text of labels) assert.doesNotMatch(text, oldBrand);
}
export async function verify({ activity, pi, folder, step, marker, desktop }) {
  const { _electron } = createRequire(join(pi, 'package.json'))('playwright');
  const app = await _electron.launch({
    cwd: pi,
    args: [desktop.entry],
    env: desktop.env,
    chromiumSandbox: true,
    timeout: 45000,
  });
  const snap = (page, name) => page.screenshot({ path: join(folder, name + '-' + step + '.png'), timeout: 4500 });
  let page;
  try {
    let splash = false;
    for (let i = 0; i < 500 && !page; i++) {
      const wins = app.windows();
      const boot = wins.find((w) => w.url().includes('splash.html'));
      if (boot && !splash) {
        await boot.locator('.name').waitFor({ timeout: 5000 });
        assert.equal(await boot.locator('.name').innerText(), product);
        await boot.locator('img.mark').evaluate((img) => img.decode());
        await audit(boot);
        await snap(boot, 'opening');
        splash = true;
      }
      page = wins.find((w) => w.url().startsWith('app://pi-kit/') && !w.url().includes('__ui-storage'));
      if (!page) await delay(80);
    }
    assert.ok(splash, 'No verified loading screen');
    assert.ok(page, 'The workbench did not appear');
    page.setDefaultTimeout(20000);
    await page.locator('pk-root .pk-shell').waitFor();
    const productName = await app.evaluate(({ app }) => app.getName());
    assert.equal(productName, product);
    const direct = activity === 'persistence' || step === 0 || activity === 'rename';
    const expected = activity === 'rename' && step === 2 ? marker : 'SIM-ONE';
    const item = page.locator('.pk-thread').filter({ hasText: expected }).first();
    const trust = page.getByRole('button', { name: 'Trust once', exact: true });
    await trust.or(item).first().waitFor();
    await delay(450);
    await audit(page);
    if (direct) {
      assert.equal(await trust.isVisible(), false, 'Unexpected folder trust dialog');
    } else if (await trust.isVisible()) {
      await trust.click();
      await page.locator('pk-trust-dialog dialog').waitFor({ state: 'detached' });
    }
    if (!direct) await item.click();
    await page
      .locator('.pk-hint')
      .getByText(/Configured model · Astra on Gorombo Connect Brain/)
      .first()
      .waitFor();
    const box = page
      .locator(
        'pk-composer textarea:visible, textarea[aria-label*="Message"]:visible, [contenteditable="true"][role=textbox]:visible',
      )
      .first();
    await box.waitFor();
    await audit(page);
    const logos = page.locator('pk-logo img:visible');
    await logos.first().waitFor();
    assert.ok(
      await logos.evaluateAll((imgs) => imgs.every((img) => img.naturalWidth > 0 && img.src.endsWith('/gorombo.png'))),
    );
    if (activity === 'persistence') {
      await checkPersistence(app, page, step, marker);
      return;
    }
    if (step === 0) {
      assert.ok(await box.isEditable(), 'The Astra composer must be ready');
      await snap(page, 'direct-launch');
      return;
    }
    if (activity === 'rename') {
      const header = page.getByTestId('chat-header').locator('h1');
      if (step === 1) {
        await item.hover();
        await item.locator('summary.more').click();
        await page.getByRole('button', { name: 'Rename', exact: true }).click();
        const field = page.getByRole('textbox', { name: 'Thread name', exact: true });
        await field.fill(marker);
        await field.press('Enter');
      }
      await header.filter({ hasText: marker }).waitFor({ timeout: 5000 });
      assert.equal((await header.innerText()).trim(), marker);
      await page.locator('.pk-thread').getByText(marker, { exact: true }).first().waitFor({ timeout: 5000 });
      await snap(page, 'rename');
      return;
    }
    if (activity) {
      const prompts = {
        stream:
          'Without tools, write exactly 12 separate plain text paragraphs about the water cycle. Give each paragraph two sentences. Start your answer with a standalone paragraph containing only the uppercase words RIVER NOTES. Do not use headings or lists.',
        account:
          'Is my GitHub account connected here? Verify my signed-in account right now. Reply with only my GitHub login, no formatting. Do not access a repository.',
        coding:
          'Read only. Delegate to the Coding Worker to use coding_github_read_context with owner dansasser repo sim-one-alpha issueNumber 100. Return only the exact issue title. Do not use shell or make changes.',
        research:
          'Use the Research Worker for a fresh read-only github_research lookup of the public repository withastro/flue. Verify its repository name. Respond with only the full owner/repo, preserving lowercase.',
      };
      const disclosure = page.locator('details.pk-think, details.pk-work-row').first();
      const summary = disclosure.locator('summary');
      const reply = page.getByText(marker, { exact: true });
      const states = [];
      const partialLengths = new Set();
      if (step === 1) {
        await box.fill(prompts[activity]);
        await page.getByTestId('send').filter({ visible: true }).first().click();
        await summary.filter({ hasText: 'Working' }).waitFor({ timeout: 18000 });
        assert.equal(await reply.count(), 0);
        if (!(await disclosure.evaluate((el) => el.open))) await summary.click();
        await disclosure.locator('.trace').waitFor();
        await page.waitForFunction(
          () => {
            const el = document.querySelector('details.pk-think[open] summary, details.pk-work-row[open] summary');
            return el && /\d+s/.test(el.innerText);
          },
          undefined,
          { timeout: 10000 },
        );
        await snap(page, 'activity');
        await summary.click();
        await disclosure.locator('.trace').waitFor({ state: 'hidden' });
        await snap(page, 'collapsed');
        await summary.click();
        await disclosure.locator('.trace').waitFor();
        console.log('Verified live activity, clock, collapse and expand before reply.');
        const started = Date.now();
        let last = '';
        while (Date.now() - started < 180000) {
          if (activity === 'stream') {
            const length = await page
              .locator('copilot-chat-assistant-message pk-prose')
              .first()
              .evaluateAll((els) => els[0]?.innerText?.length ?? 0);
            if (length && (await summary.innerText()).includes('Working')) {
              partialLengths.add(length);
              if (partialLengths.size === 2) await snap(page, 'streaming');
            }
          }
          const text = await disclosure.locator('.trace').textContent({ timeout: 5000 });
          if (text !== last) {
            last = text;
            states.push(text);
            if (states.length > 1 && (await summary.innerText()).includes('Working')) {
              await snap(page, 'progress');
            }
          }
          if ((await summary.innerText()).includes('Activity')) break;
          await delay(110);
        }
      }
      await reply.last().waitFor({ timeout: 15000 });
      await delay(600);
      assert.equal(await reply.count(), 1);
      assert.equal(await page.locator('details.pk-think, details.pk-work-row').count(), 1);
      assert.match(await summary.innerText(), /Activity/);
      if (!(await disclosure.evaluate((el) => el.open))) await summary.click();
      const trace = await disclosure.locator('.trace').innerText();
      if (activity === 'stream') {
        if (step === 1) {
          assert.ok(partialLengths.size > 1, 'Expected visible incremental answer text.');
          assert.ok(states.some((state) => state.includes('Writing reply.')), 'Missing live writing status.');
        }
      } else
        assert.match(trace, { account: /Check GitHub login/, coding: /Coding Â·/, research: /Research Â·/ }[activity]);
      await snap(page, 'settled');
      writeFileSync(
        join(folder, 'review-' + step + '.json'),
        JSON.stringify({
          activity,
          step,
          clockAndToggle: step === 1,
          updates: states.length,
          partialLengths: [...partialLengths],
          trace,
          replies: await reply.count(),
        }),
      );
      return;
    }
    const checkAnswer = (text) => page.locator('pk-turn')
      .filter({ has: page.getByText(text, { exact: true }) })
      .getByText('Answered by Astra on Gorombo Connect Brain', { exact: true })
      .waitFor();
    if (step === 2) await checkAnswer(marker);
    await snap(page, 'ready');
    console.log('Verified Windows app, splash, logo, chat and Astra selection.');
    const answer = step === 1 ? marker : 'AGAIN-' + marker;
    await box.fill(
      step === 1
        ? 'Ollie, our label for this chat is ' + marker + '. Reply only with the label. Do not use tools.'
        : 'Ollie, reply with our earlier label prefixed with AGAIN- and nothing else. Do not use tools.',
    );
    const send = page.getByTestId('send').filter({ visible: true }).first();
    if (step === 1) await send.click();
    else await box.press('Enter');
    const reply = page.getByText(answer, { exact: true });
    await reply.last().waitFor({ timeout: 90000 });
    await checkAnswer(answer);
    await delay(700);
    assert.equal(await reply.count(), 1);
    await audit(page);
    await snap(page, 'reply');
    writeFileSync(
      join(folder, 'review-' + step + '.json'),
      JSON.stringify({ step, productName, splash, logos: await logos.count(), answer }),
    );
  } catch (e) {
    if (page) await snap(page, 'issue').catch(() => {});
    throw e;
  } finally {
    await app.close().catch(() => {});
  }
}
