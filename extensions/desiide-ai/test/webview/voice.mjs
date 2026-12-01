/* global window, document -- used inside callbacks that Playwright runs in the page */
// VOX-1 checks in headless Chromium against the built bundle, under the webview's real CSP, with
// Chromium's fake microphone (a real getUserMedia stream of a test tone):
//   - hold the mic: real 16 kHz PCM chunks stream as `voice.audio` (in order, ~100 ms each);
//     release → `voice.stop`; the polished result lands at the caret, spoken @files become chips.
//   - a quick tap is hands-free; the next press finishes. Esc cancels.
//   - key repeats of the hotkey while held don't toggle; the repeats stopping is the release.
//   - denied mic → the kind message; no speech model → "Set up voice".
//   - send on release; reduced motion animates nothing; nothing leaves the webview origin.
// Screenshots: .screenshots/voice-<theme>-{listening,finishing,landed,error}.png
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

const SETUP = {
  ready: true,
  mode: 'hold',
  sendOnRelease: false,
  hotkey: '⌥Space',
  streaming: true,
};
const RESULT = {
  raw: 'um so fix the uh cart total rounding in total dot ts',
  text: 'Fix the cart total rounding in @src/cart/total.ts.',
  polished: true,
  timings: { transcribeMs: 280, polishMs: 410, totalMs: 690 },
  models: { transcribe: 'deepgram-nova', polish: 'groq-fast' },
};
const CHIP = {
  ref: { type: 'file', path: 'src/cart/total.ts' },
  label: 'total.ts',
  detail: 'src/cart/total.ts',
  chars: 1200,
};

async function openPanel(
  browser,
  theme,
  { setup = SETUP, reducedMotion = false, grantMic = true, view = 'panel', settingsState } = {},
) {
  const t = themeByName(theme);
  const context = await browser.newContext({
    viewport: { width: 400, height: 700 },
    deviceScaleFactor: 2,
    reducedMotion: reducedMotion ? 'reduce' : 'no-preference',
    permissions: grantMic ? ['microphone'] : [],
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
<link rel="stylesheet" href="/colors.css"></head><body class="${t.bodyClass}"><div id="root" data-view="${view}"></div>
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
  await page.addInitScript(
    ({ setup, view, settingsState }) => {
      const reply = (m) => setTimeout(() => window.postMessage(m, '*'));
      let saved;
      window.__posted = [];
      window.acquireVsCodeApi = () => ({
        postMessage: (m) => {
          window.__posted.push(m);
          if (m.type === 'settings.ready') {
            reply({ type: 'settings.state', state: settingsState });
            reply({ type: 'settings.show', section: 'voice' });
          }
          if (m.type === 'ready' && view === 'settings') {
            reply({ type: 'init', view, devMode: false, showcase: false });
          } else if (m.type === 'ready') {
            reply({ type: 'init', view: 'panel', devMode: false, showcase: false });
            reply({ type: 'prompt.restore', draft: { text: 'Please', chips: [] }, history: [] });
            reply({
              type: 'prompt.config',
              config: {
                hasModels: true,
                workflows: [{ option: 'local-single', enabled: true, hidden: false }],
                defaultPreference: 'balance',
                mock: false,
              },
            });
            reply({ type: 'prompt.tasks', active: [] });
            reply({ type: 'tasks.snapshot', tasks: [] });
            reply({ type: 'voice.setup', setup });
          }
        },
        getState: () => saved,
        setState: (s) => (saved = s),
      });
      window.__send = (m) => window.postMessage(m, '*');
    },
    { setup, view, settingsState },
  );
  await page.goto(`${origin}/index.html`);
  await page.waitForSelector(view === 'settings' ? '.ds-voice-presets' : '.dz-mic');
  return { page, context, requests, violations };
}

const posted = (page, type) =>
  page.evaluate((t) => window.__posted.filter((m) => m.type === t), type);
const sessionOf = async (page) => (await posted(page, 'voice.start'))[0]?.sessionId;

const THEMES = ['desiide-midnight', 'desiide-daylight', 'high-contrast'];
const browser = await chromium.launch({
  args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
});
mkdirSync(shots, { recursive: true });
try {
  for (const theme of THEMES) {
    const { page, context, requests, violations } = await openPanel(browser, theme);

    // Hold the mic button: the strip appears, real audio flows.
    const mic = page.locator('.dz-mic');
    const box = await mic.boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.waitForSelector('.dz-voice--live .dz-voice__wave');
    await page.waitForFunction(
      () => window.__posted.filter((m) => m.type === 'voice.audio').length >= 5,
    );
    const sessionId = await sessionOf(page);
    assert.ok(sessionId, 'voice.start posted');
    const chunks = await posted(page, 'voice.audio');
    assert.deepEqual(
      chunks.map((c) => c.seq),
      chunks.map((_, i) => i),
      'chunks in order from 0',
    );
    assert.ok(chunks.every((c) => c.sessionId === sessionId));
    // ~100 ms of 16 kHz 16-bit mono = 3200 bytes = 4268 base64 chars.
    const sizes = chunks.slice(0, -1).map((c) => atob(c.data).length);
    assert.ok(
      sizes.every((n) => n === 3200),
      `chunk sizes ${sizes}`,
    );
    assert.equal(await mic.getAttribute('aria-pressed'), 'true');
    // A partial from a streaming transcriber.
    await page.evaluate(
      (id) =>
        window.__send({
          type: 'voice.partial',
          sessionId: id,
          text: 'fix the cart total rounding',
        }),
      sessionId,
    );
    await page.waitForSelector('text=fix the cart total rounding');
    await page.screenshot({ path: join(shots, `voice-${theme}-listening.png`) });

    // Release after holding → stop.
    await page.waitForTimeout(400);
    await page.mouse.up();
    await page.waitForSelector('.dz-voice--finishing');
    assert.deepEqual(await posted(page, 'voice.stop'), [{ type: 'voice.stop', sessionId }]);
    await page.screenshot({ path: join(shots, `voice-${theme}-finishing.png`) });

    // The result lands at the caret (after the restored "Please"), the file becomes a chip.
    await page.evaluate(
      ({ id, result, chip }) =>
        window.__send({
          type: 'voice.result',
          sessionId: id,
          result,
          chips: [chip],
          text: 'fix the cart total rounding in total.ts.',
        }),
      { id: sessionId, result: RESULT, chip: CHIP },
    );
    await page.waitForSelector('.dz-voice', { state: 'detached' });
    assert.equal(
      await page.inputValue('#desiide-prompt'),
      'Please fix the cart total rounding in total.ts.',
    );
    assert.ok(await page.$('.desiide-prompt__chip >> text=total.ts'));
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'desiide-prompt');
    // AC6: screen readers hear what landed.
    assert.ok(
      await page.$(
        '[role="status"][aria-live="polite"] >> text=Added: fix the cart total rounding in total.ts.',
      ),
    );
    await page.screenshot({ path: join(shots, `voice-${theme}-landed.png`) });

    // A late result for a cancelled session never lands.
    await page.evaluate(() => window.__send({ type: 'voice.hotkey' }));
    await page.waitForSelector('.dz-voice--live');
    await page.keyboard.press('Escape');
    await page.waitForSelector('.dz-voice', { state: 'detached' });
    const cancelled = (await posted(page, 'voice.start')).at(-1).sessionId;
    assert.deepEqual((await posted(page, 'voice.cancel')).at(-1), {
      type: 'voice.cancel',
      sessionId: cancelled,
    });
    await page.evaluate(
      ({ id, result }) =>
        window.__send({
          type: 'voice.result',
          sessionId: id,
          result,
          chips: [],
          text: 'SHOULD NOT LAND',
        }),
      { id: cancelled, result: RESULT },
    );
    await page.waitForTimeout(100);
    assert.ok(!(await page.inputValue('#desiide-prompt')).includes('SHOULD NOT LAND'));

    // Hotkey held: OS key repeats don't toggle; when they stop, it finishes.
    await page.evaluate(() => window.__send({ type: 'voice.hotkey' }));
    await page.waitForSelector('.dz-voice--live');
    for (let i = 0; i < 6; i++) {
      await page.waitForTimeout(80);
      await page.evaluate(() => window.__send({ type: 'voice.hotkey' }));
    }
    assert.ok(await page.$('.dz-voice--live'), 'still listening while repeats arrive');
    await page.waitForSelector('.dz-voice--finishing', { timeout: 2000 });
    const held = (await posted(page, 'voice.start')).at(-1).sessionId;
    assert.deepEqual((await posted(page, 'voice.stop')).at(-1), {
      type: 'voice.stop',
      sessionId: held,
    });
    await page.evaluate(
      (id) =>
        window.__send({
          type: 'voice.error',
          sessionId: id,
          message: 'Deepgram rejected the API key',
          hint: 'Check the Deepgram key in Settings → Voice.',
          action: 'setup',
        }),
      held,
    );
    await page.waitForSelector('.dz-voice--error >> text=Set up voice');
    await page.screenshot({ path: join(shots, `voice-${theme}-error.png`) });
    await page.click('.dz-voice--error button:has-text("Set up voice")');
    assert.ok((await posted(page, 'command')).some((m) => m.command === 'desiide.openSettings'));

    // Quick tap = hands-free: release does nothing, the next press finishes.
    await page.evaluate(() => window.__send({ type: 'voice.hotkey' }));
    await page.waitForSelector('.dz-voice--live');
    await page.waitForTimeout(900); // no repeats: a tap
    assert.ok(await page.$('.dz-voice--live'), 'hands-free keeps listening');
    await page.evaluate(() => window.__send({ type: 'voice.hotkey' }));
    await page.waitForSelector('.dz-voice--finishing');

    assert.deepEqual(violations, [], `${theme}: no CSP violations`);
    assert.ok(
      requests.every((u) => u.startsWith(origin)),
      `${theme}: no request left the webview`,
    );
    await context.close();
    console.log(`ok ${theme}`);
  }

  // Not set up: the mic explains and offers setup.
  {
    const { page, context } = await openPanel(browser, 'desiide-midnight', {
      setup: { ...SETUP, ready: false },
    });
    await page.click('.dz-mic');
    await page.waitForSelector(".dz-voice--error >> text=Voice isn't set up yet.");
    assert.deepEqual(await posted(page, 'voice.start'), []);
    await context.close();
  }

  // Mic denied (as the OS reports it: NotAllowedError): the kind message, and the host hears why.
  {
    const { page, context } = await openPanel(browser, 'desiide-midnight');
    await page.evaluate(() => {
      navigator.mediaDevices.getUserMedia = () =>
        Promise.reject(new DOMException('Permission denied', 'NotAllowedError'));
    });
    await page.evaluate(() => window.__send({ type: 'voice.hotkey' }));
    await page.waitForSelector(
      ".dz-voice--error >> text=Desiide can't hear you: microphone access is off.",
    );
    assert.match(await page.textContent('.dz-voice--error'), /Privacy & Security → Microphone/);
    assert.equal((await posted(page, 'voice.micProblem'))[0]?.problem, 'denied');
    assert.equal((await posted(page, 'voice.cancel')).length, 1);
    await context.close();
  }

  // Settings → Voice: pick a service, record the 4 s test with the (fake) mic, see raw vs tidied.
  {
    const settingsState = {
      workspace: true,
      models: [],
      roles: {},
      jev: { enabled: false, keyStatus: 'none', redactPaths: false },
      gating: { mode: 'conservative', warnings: [], denyList: [], defaultSensitiveGlobs: [] },
      project: { sensitiveGlobs: [], detected: {}, invalid: false },
      voice: {
        transcribe: {
          config: {
            id: 'deepgram',
            kind: 'transcribe',
            provider: 'deepgram',
            model: 'nova-3',
            apiKey: 'secret:deepgram',
          },
          keyStatus: 'set',
          locality: 'cloud',
          host: 'api.deepgram.com',
        },
        polish: true,
        mode: 'hold',
        sendOnRelease: false,
        vocabulary: ['Desiide'],
        hotkey: '⌥Space',
      },
      problems: [],
    };
    const { page, context, violations } = await openPanel(browser, 'desiide-midnight', {
      view: 'settings',
      settingsState,
    });
    assert.ok(await page.$('.ds-voice-preset.is-on >> text=Deepgram'));
    assert.match(await page.textContent('.ds-voice-where'), /goes to Deepgram while you talk/);
    await page.click('.ds-voice-preset >> text=On this computer');
    assert.match(await page.textContent('.ds-voice-where'), /stays on this computer/);
    await page.click('.ds-voice-preset >> text=Deepgram');
    await page.click('button:has-text("Say something")');
    await page.waitForSelector('button:has-text("Listening…")');
    await page.waitForFunction(
      () => window.__posted.some((m) => m.type === 'settings.testVoice'),
      null,
      { timeout: 8000 },
    );
    const pcm = (await posted(page, 'settings.testVoice'))[0].pcm;
    const bytes = atob(pcm).length;
    assert.ok(
      bytes > 3.5 * 32_000 && bytes <= 4.2 * 32_000,
      `~4 s of 16 kHz PCM, got ${bytes} bytes`,
    );
    await page.evaluate((result) => window.__send({ type: 'settings.voiceTest', result }), {
      ...RESULT,
      raw: 'um hello desiide so like fix the uh cart total',
      text: 'Hello Desiide, fix the cart total.',
    });
    await page.waitForSelector('.ds-voice-result >> text=Hello Desiide, fix the cart total.');
    await page.screenshot({ path: join(shots, 'voice-settings.png'), fullPage: true });
    assert.deepEqual(violations, []);
    await context.close();
  }

  // Send on release.
  {
    const { page, context } = await openPanel(browser, 'desiide-midnight', {
      setup: { ...SETUP, sendOnRelease: true },
    });
    await page.evaluate(() => window.__send({ type: 'voice.hotkey' }));
    await page.waitForSelector('.dz-voice--live');
    await page.click('.dz-voice__stop');
    const id = await sessionOf(page);
    await page.evaluate(
      ({ id, result }) =>
        window.__send({
          type: 'voice.result',
          sessionId: id,
          result,
          chips: [],
          text: 'Fix the bug.',
        }),
      { id, result: RESULT },
    );
    await page.waitForFunction(() => window.__posted.some((m) => m.type === 'prompt.submit'));
    assert.equal((await posted(page, 'prompt.submit'))[0].instruction, 'Please Fix the bug.');
    await context.close();
  }

  // Reduced motion: nothing animates while listening or polishing.
  {
    const { page, context } = await openPanel(browser, 'desiide-midnight', { reducedMotion: true });
    await page.evaluate(() => window.__send({ type: 'voice.hotkey' }));
    await page.waitForSelector('.dz-voice--live');
    await page.waitForTimeout(300);
    assert.equal(await page.evaluate(() => document.getAnimations().length), 0);
    await context.close();
  }
  console.log('voice webview: all checks passed');
} finally {
  await browser.close();
}
