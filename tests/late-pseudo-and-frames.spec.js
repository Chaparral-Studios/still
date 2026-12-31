// @ts-check
// Two holes found by loading the real extension against small test pages:
//  - a spinner drawn with ::before/::after and switched on after load (the
//    animationstart handler asked the element, not its pseudo-elements);
//  - blob: and data: frames, which the manifest never injected into.
// The frame tests need the manifest, so they load the unpacked extension.
const { test, expect, chromium } = require('@playwright/test');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const EXT = path.resolve(__dirname, '..', 'web-extension');
const SPIN = '@keyframes k { to { transform: translateX(90px) } }' +
  '.l::after { content: ""; display: block; width: 30px; height: 30px; background: red; animation: k 1s infinite }';
const FRAME = `<style>${SPIN}</style><div class="l"></div>`;
const PAGE = `<!doctype html><style>${SPIN}</style><div id="light"></div><div id="open"></div><div id="closed"></div>
<iframe id="data" src="data:text/html,${encodeURIComponent(FRAME)}"></iframe><iframe id="blob"></iframe>
<script>
  document.getElementById('blob').src = URL.createObjectURL(new Blob([${JSON.stringify(FRAME)}], { type: 'text/html' }));
  window.__t = { light: document.getElementById('light') };
  for (const mode of ['open', 'closed']) {
    const root = document.getElementById(mode).attachShadow({ mode });
    root.innerHTML = '<style>${SPIN}</style><div></div>';
    window.__t[mode] = root.querySelector('div');
  }
</script>`;

const moving = (el) => el.getAnimations({ subtree: true }).filter((a) => a.playState === 'running').length;

let server, base, context, worker;
test.beforeAll(async () => {
  server = http.createServer((req, res) => { res.setHeader('Content-Type', 'text/html'); res.end(PAGE); });
  await new Promise((r) => server.listen(0, '127.0.0.1', () => r(null)));
  base = `http://127.0.0.1:${server.address().port}/`;
  context = await chromium.launchPersistentContext(fs.mkdtempSync(path.join(os.tmpdir(), 'still-ext-')), {
    channel: 'chromium', headless: true,
    args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`],
  });
  worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
});
test.afterAll(async () => { await context?.close(); await new Promise((r) => server.close(r)); });

async function open(allowlist) {
  await worker.evaluate((list) => chrome.storage.local.set({ enabled: true, allowlist: list }), allowlist);
  const page = await context.newPage();
  await page.goto(base);
  await page.waitForFunction((off) =>
    document.documentElement.hasAttribute(off ? 'data-still-off' : 'data-still-on'), allowlist.length > 0);
  return page;
}
const frameSpinners = (page) => Promise.all(page.frames().slice(1).map((f) => f.evaluate(
  () => document.getAnimations().filter((a) => a.playState === 'running').length)));

test('a ::after spinner switched on by a class change is stopped, in the page and in shadow roots', async () => {
  const page = await open([]);
  for (const where of ['light', 'open', 'closed']) {
    // Only a class changes, so no DOM scan runs: animationstart is the one chance.
    const el = await page.evaluateHandle((w) => window.__t[w], where);
    await page.evaluate((e) => { e.className = 'l'; }, el);
    await page.waitForTimeout(150);
    expect(await page.evaluate(moving, el), where).toBe(0);
  }
  await page.close();
});

test('animations inside blob: and data: frames are stopped', async () => {
  const page = await open([]);
  await expect.poll(() => frameSpinners(page)).toEqual([0, 0]);
  await page.close();
});

test('allowing a site also allows its blob: and data: frames', async () => {
  const page = await open(['127.0.0.1']);
  await page.waitForTimeout(700); // past the first timed cancellation pass
  expect(await frameSpinners(page)).toEqual([1, 1]);
  await page.close();
});
