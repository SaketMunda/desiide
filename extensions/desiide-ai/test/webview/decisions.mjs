/* global window, document -- used inside callbacks that Playwright runs in the page */
// UI-5 checks in headless Chromium against the built bundle, under the webview's real CSP.
//   AC1: the golden decisions (shared/decisions/fixtures/goldens.json, made by the real engines)
//        render in Desiide Midnight, Desiide Daylight and High Contrast. Screenshots go to
//        .screenshots/decisions-<theme>-{timeline,open}.png.
//   AC2: "Why?" shows the stored state verbatim.
//   AC4: Replay posts `decisions.replay`; a disagreeing result renders the side-by-side diff.
//   Also: the Jev pill opens settings, a focus opens the right card, reduced motion animates
//   nothing, and no request leaves the webview origin.
// Run: pnpm -F desiide-ai test:webview (builds first). Not in verify.sh: it needs a browser.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { colorsFor, cssVars, themeByName } from '../../scripts/webview-themes.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const shots = join(root, '.screenshots');
const origin = 'https://desiide-webview.test';
const nonce = 'dGVzdC1ub25jZQ==';
const types = {
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.ttf': 'font/ttf',
  '.woff2': 'font/woff2',
};
const csp = [
  "default-src 'none'",
  `img-src ${origin} data:`,
  `font-src ${origin}`,
  `style-src ${origin}`,
  `script-src 'nonce-${nonce}' 'strict-dynamic'`,
].join('; ');

const goldens = JSON.parse(
  readFileSync(join(root, 'shared/decisions/fixtures/goldens.json'), 'utf8'),
);
// Recent timestamps so the timeline reads "just now" / "min ago" like a live session.
const now = Date.now();
const records = goldens.records.map((r, i) => ({
  ...r,
  ts: new Date(now - (i + 1) * 47_000).toISOString(),
}));
const state = {
  records,
  tasks: [
    { id: 'task-billing', title: 'Add tax to invoices' },
    { id: 'task-cart', title: 'Fix the cart total rounding' },
  ],
  reasons: goldens.reasons,
  jev: 'off',
  savings: {
    localTasks: 7,
    cloudTasks: 2,
    complete: true,
    savedUsd: 0.42,
    spentUsd: 0.11,
    baselineUsd: 0.53,
  },
  thresholds: {
    mode: 'conservative',
    values: {
      autoSafeNowMin: 0.9,
      autoReversibleMin: 0.8,
      autoHighRiskMax: 0.2,
      blockSafeNowBelow: 0,
      maxAutoEditFiles: 1,
    },
  },
  more: false,
};

async function openView(browser, theme, { reducedMotion = false } = {}) {
  const t = themeByName(theme);
  const context = await browser.newContext({
    viewport: { width: 380, height: 860 },
    deviceScaleFactor: 2,
    reducedMotion: reducedMotion ? 'reduce' : 'no-preference',
  });
  const page = await context.newPage();
  const requests = [];
  const violations = [];
  page.on('request', (r) => requests.push(r.url()));
  page.on('console', (m) => {
    if (/Content Security Policy/i.test(m.text())) violations.push(m.text());
  });
  await page.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === '/index.html') {
      return route.fulfill({
        contentType: 'text/html',
        body: `<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<link rel="stylesheet" href="/dist/codicons/codicon.css"><link rel="stylesheet" href="/dist/webview/main.css">
<link rel="stylesheet" href="/colors.css"></head><body class="${t.bodyClass}"><div id="root" data-view="decisions"></div>
<script type="module" nonce="${nonce}" src="/dist/webview/main.js"></script></body></html>`,
      });
    }
    if (url.pathname === '/colors.css')
      return route.fulfill({ contentType: 'text/css', body: cssVars(colorsFor(t)) });
    const file = join(root, url.pathname);
    return route.fulfill({
      contentType: types[extname(file)] ?? 'application/octet-stream',
      body: readFileSync(file),
    });
  });
  await page.addInitScript((initial) => {
    const reply = (m) => setTimeout(() => window.postMessage(m, '*'));
    let saved;
    window.__posted = [];
    window.acquireVsCodeApi = () => ({
      postMessage: (m) => {
        window.__posted.push(m);
        if (m.type === 'ready') {
          reply({ type: 'init', view: 'decisions', devMode: false, showcase: false });
          reply({ type: 'decisions.state', state: initial });
        }
      },
      getState: () => saved,
      setState: (s) => (saved = s),
    });
    window.__send = (m) => window.postMessage(m, '*');
  }, state);
  await page.goto(`${origin}/index.html`);
  await page.waitForSelector('.dz-timeline .dz-card');
  return { page, context, requests, violations };
}

const THEMES = ['desiide-midnight', 'desiide-daylight', 'high-contrast'];
const browser = await chromium.launch();
mkdirSync(shots, { recursive: true });
try {
  for (const theme of THEMES) {
    const { page, context, requests, violations } = await openView(browser, theme);

    // AC1: "This task" = the newest task (the Jev-answered billing check).
    let cards = await page.$$eval('.dz-card', (els) => els.map((e) => e.textContent));
    assert.equal(cards.length, 1, `${theme}: one card for the newest task`);
    assert.match(cards[0], /Your call on npm run migrate/);
    assert.ok(await page.$('.dz-engine--jev'), 'Jev badge');
    assert.match(
      await page.textContent('.dz-savings'),
      /~\$0\.42 saved.*7 of 9 tasks stayed on your machine.*estimate/,
    );

    // Everything: all five golden cards, newest first, with their tones.
    await page.click('text=Everything');
    cards = await page.$$eval('.dz-card', (els) =>
      els.map((e) => [e.className, e.querySelector('.dz-card__headline').textContent]),
    );
    assert.equal(cards.length, 5);
    assert.deepEqual(
      cards.map(([c]) => c.match(/dz-card--(\w+)/)[1]),
      ['needs', 'blocked', 'needs', 'done', 'decision'],
    );
    assert.match(
      cards[1][1],
      /^Stopped git push --force origin main: force-pushes or deletes main\/master\.$/,
    );
    assert.match(cards[3][1], /^Went ahead with git status/);
    assert.match(cards[4][1], /^Local model goes first\./);
    await page.screenshot({ path: join(shots, `decisions-${theme}-timeline.png`) });

    // Open the rules migration card: the math, Why?, Replay.
    const card = page.locator('.dz-card').nth(2);
    await card.locator('.dz-card__toggle').click();
    assert.match(await card.textContent(), /Safe to run now\?.*Can it be undone\?.*Risky area\?/s);
    assert.match(await card.textContent(), /risk_gate@1/);
    await card.locator('text=Why?').click();
    // AC2: the shown JSON is the stored state.
    const shown = JSON.parse(await card.locator('.dz-why__state pre').first().textContent());
    assert.deepEqual(shown, records.find((r) => r.id === 'golden-05').state);
    await card.locator('button:has-text("Replay")').click();
    const asked = await page.evaluate(() =>
      window.__posted.filter((m) => m.type === 'decisions.replay'),
    );
    assert.deepEqual(asked, [{ type: 'decisions.replay', id: 'golden-05' }]);
    // AC4: Jev disagrees → side-by-side with the differing rows marked.
    await page.evaluate(() =>
      window.__send({
        type: 'decisions.replayed',
        id: 'golden-05',
        replay: {
          rules: {
            engine: 'rules',
            result: { kind: 'noul', answer: 'no', pYes: 0.15 },
            policyOutcome: 'confirm',
            latencyMs: 2,
          },
          jev: {
            engine: 'jev',
            result: { kind: 'noul', answer: 'yes', pYes: 0.99 },
            policyOutcome: 'auto',
            latencyMs: 212,
          },
          differs: true,
        },
      }),
    );
    await card.locator('.dz-replay--differs').waitFor();
    assert.equal(await card.locator('tr.is-diff').count(), 2);
    await card.scrollIntoViewIfNeeded();
    await page.screenshot({ path: join(shots, `decisions-${theme}-open.png`), fullPage: true });

    // Jev pill → settings.
    await page.click('.dz-jev');
    assert.ok(
      await page.evaluate(() =>
        window.__posted.some((m) => m.type === 'decisions.openJevSettings'),
      ),
    );

    // A focus from the transcript (any record of a check) opens that card in its task.
    await page.evaluate(() => window.__send({ type: 'decisions.focus', decisionId: 'golden-03' }));
    await page.waitForSelector('#decision-golden-01.is-open');

    assert.deepEqual(violations, [], `${theme}: no CSP violations`);
    assert.ok(
      requests.every((u) => u.startsWith(origin)),
      `${theme}: no request left the webview`,
    );
    await context.close();
    console.log(`ok ${theme}`);
  }

  // Empty state.
  {
    const { page, context } = await openView(browser, 'desiide-midnight');
    await page.evaluate(
      (s) =>
        window.__send({
          type: 'decisions.state',
          state: { ...s, records: [], tasks: [], savings: undefined },
        }),
      state,
    );
    await page.waitForSelector('.dz-dec__empty');
    await page.screenshot({ path: join(shots, 'decisions-desiide-midnight-empty.png') });
    await context.close();
  }

  // Reduced motion: a decision landing animates nothing.
  {
    const { page, context } = await openView(browser, 'desiide-midnight', { reducedMotion: true });
    const fresh = { ...records[0], id: 'fresh-1', ts: new Date().toISOString() };
    await page.evaluate((s) => window.__send({ type: 'decisions.state', state: s }), {
      ...state,
      records: [fresh, ...state.records],
    });
    await page.waitForSelector('#decision-fresh-1');
    assert.equal(await page.evaluate(() => document.getAnimations().length), 0);
    await context.close();
  }
  {
    const { page, context } = await openView(browser, 'desiide-midnight');
    const fresh = { ...records[0], id: 'fresh-2', ts: new Date().toISOString() };
    await page.evaluate((s) => window.__send({ type: 'decisions.state', state: s }), {
      ...state,
      records: [fresh, ...state.records],
    });
    await page.waitForSelector('#decision-fresh-2.is-landing');
    await context.close();
  }
  console.log('decisions webview: all checks passed');
} finally {
  await browser.close();
}
