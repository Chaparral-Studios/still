// @ts-check
// Motion made by giving an element a new class every frame (CSS-in-JS, step
// sprites). Inline style never changes, so the JS-motion detector cannot see
// it. Prompted by theguardian.com changing one element's class 166 times
// during a page load, 2026-12-31.
const { test, expect } = require('@playwright/test');
const path = require('path');
const http = require('http');

const CONTENT_SCRIPT = path.resolve(__dirname, '..', 'web-extension', 'content.js');

const PAGE = `<!doctype html><html><head><style>
  body { margin: 0; }
  .menu { width: 100px; } .menu.open { width: 300px; }
  .f0 { background-position: 0 0; } .f1 { background-position: -20px 0; }
  .f2 { background-position: -40px 0; } .f3 { background-position: -60px 0; }
</style><style id="sheet"></style></head><body>
  <div id="bar" style="height:20px; background:#06c"></div>
  <div id="sprite" style="width:20px; height:20px"></div>
  <div id="menu" class="menu" style="height:20px"></div>
  <div id="label"></div>
  <script>
    const $ = (id) => document.getElementById(id);
    // What CSS-in-JS does with a changing style: one new class per value.
    const cssInJs = (el, decl) => {
      const rules = $('sheet').sheet, name = 'c' + rules.cssRules.length;
      rules.insertRule('.' + name + ' { ' + decl + ' }', rules.cssRules.length);
      el.className = name;
    };
    window.grow = (frames) => { let i = 0; window.done = false;
      (function f() { cssInJs($('bar'), 'width: ' + (++i * 4) + 'px'); if (i < frames) requestAnimationFrame(f); else window.done = true; })(); };
    window.pulse = () => { let i = 0; (function f() { cssInJs($('bar'), 'width: 50px; opacity: ' + (0.5 + 0.4 * Math.sin(++i / 9))); requestAnimationFrame(f); })(); };
    window.cycle = () => { let i = 0; setInterval(() => { $('sprite').className = 'f' + (++i % 4); }, 100); };
    window.states = async (id, prop, ms) => { const seen = []; const t0 = performance.now();
      while (performance.now() - t0 < ms) { const v = getComputedStyle($(id))[prop]; if (seen[seen.length - 1] !== v) seen.push(v); await new Promise(requestAnimationFrame); }
      return seen; };
  </script>
</body></html>`;

let server, baseURL;
test.beforeAll(async () => {
  server = http.createServer((req, res) => { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end(PAGE); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseURL = `http://127.0.0.1:${server.address().port}`;
});
test.afterAll(async () => { await new Promise((resolve) => server.close(resolve)); });

async function setup(page, extension = true) {
  await page.addInitScript(() => {
    window.browser = {
      storage: { local: { get(keys, cb) { cb({ enabled: true, allowlist: [] }); }, set() {} } },
      runtime: { onMessage: { addListener() {} }, sendMessage() { return Promise.resolve(); }, getURL(p) { return 'http://127.0.0.1:1/' + p; } },
    };
  });
  await page.goto(baseURL + '/');
  if (extension) { await page.addScriptTag({ path: CONTENT_SCRIPT }); await page.waitForTimeout(200); }
}

test('without Still, a bar grown by class swaps glides', async ({ page }) => {
  await setup(page, false);
  const seen = await page.evaluate(() => { window.grow(60); return window.states('bar', 'width', 1300); });
  expect(seen.length).toBeGreaterThan(30);
});

test('a bar grown by class swaps goes straight to its final width', async ({ page }) => {
  await setup(page);
  const seen = await page.evaluate(() => { window.grow(60); return window.states('bar', 'width', 1800); });
  expect(await page.evaluate(() => window.done)).toBe(true);
  expect(seen.length).toBeLessThanOrEqual(7);
  expect(seen[seen.length - 1]).toBe('240px');
  expect(await page.locator('[data-still-class-hold]').count()).toBe(0);
});

test('an endless class-driven pulse stays still, and visible', async ({ page }) => {
  await setup(page);
  await page.evaluate(() => window.pulse());
  await page.waitForTimeout(2300);
  const seen = await page.evaluate(() => window.states('bar', 'opacity', 800));
  expect(seen).toEqual(['1']);
});

test('a slow sprite that cycles classes is held', async ({ page }) => {
  await setup(page);
  await page.evaluate(() => window.cycle());
  await page.waitForTimeout(700);
  const seen = await page.evaluate(() => window.states('sprite', 'backgroundPositionX', 1000));
  expect(seen.length).toBe(1);
});

test('a one-off class change applies at once', async ({ page }) => {
  await setup(page);
  const width = await page.evaluate(async () => {
    document.getElementById('menu').classList.add('open');
    await new Promise(requestAnimationFrame);
    return getComputedStyle(document.getElementById('menu')).width;
  });
  expect(width).toBe('300px');
});

test('an element with text keeps following its text', async ({ page }) => {
  await setup(page);
  const held = await page.evaluate(async () => {
    const el = document.getElementById('label'); el.style.display = 'inline-block';
    for (let i = 0; i < 20; i++) { el.className = 'x' + i; el.textContent += 'word '; await new Promise(requestAnimationFrame); }
    return el.hasAttribute('data-still-class-hold');
  });
  expect(held).toBe(false);
});

test('turning Still off releases a held element', async ({ page }) => {
  await setup(page);
  await page.evaluate(() => window.cycle());
  await expect(page.locator('#sprite[data-still-class-hold]')).toHaveCount(1);
  // Released in the same task; the page's next change may start a new run.
  const released = await page.evaluate(() => { window.__still.unpinAllStyles(); return !document.querySelector('[data-still-class-hold]'); });
  expect(released).toBe(true);
});

// One rewrite per element made the browser restyle the page once per element:
// 300 at once froze a 5,000-element page for over a second.
test('many elements swapping at once are held with one stylesheet write', async ({ page }) => {
  await setup(page);
  const { writes, held } = await page.evaluate(async () => {
    const els = Array.from({ length: 50 }, () => document.body.appendChild(document.createElement('div')));
    const frame = () => new Promise(requestAnimationFrame);
    let writes = 0;
    const isSheet = (n) => (n.nodeType === 3 ? n.parentNode : n)?.id === '__still-hold';
    new MutationObserver((list) => {
      for (const m of list) if (isSheet(m.target)) writes++;
    }).observe(document.documentElement, { subtree: true, childList: true, characterData: true });
    for (let i = 0; i < 12; i++) { els.forEach((el) => { el.className = 'f' + (i % 4); }); await frame(); }
    return { writes, held: document.querySelectorAll('[data-still-class-hold]').length };
  });
  expect(held).toBe(50);
  expect(writes).toBeLessThanOrEqual(2);
});
