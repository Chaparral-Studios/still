// @ts-check
// Counting numbers: text rewritten every frame ("$48B+" counting up from 0 when
// a stats block scrolls into view). User report 2026-12-31, clickpay.com.
// Contract: the intermediate values never paint, the final value is the page's.
const { test, expect } = require('@playwright/test');
const path = require('path');
const http = require('http');

const CONTENT_SCRIPT = path.resolve(__dirname, '..', 'web-extension', 'content.js');
const MAIN_WORLD_PATCH = path.resolve(__dirname, '..', 'web-extension', 'main-world-patch.js');

const PAGE = `<!doctype html><html><body>
  <p>$<span id="final">48</span>B+</p>
  <p><span id="five">5</span>M</p>
  <p><span id="zero">0</span></p>
  <p id="mixed">0<sup>+</sup></p>
  <p id="wrapped"><b>0</b></p>
  <p><span id="node">0</span></p>
  <p style="font-size:30px"><span id="readback">0</span></p>
  <p><span id="clock">10</span></p>
  <p><span id="ticker">0</span></p>
  <p><span id="endless">0.00</span></p>
  <p id="digits"><span>0</span><span>0</span><span>0</span></p>
  <p id="words">step one</p>
  <input id="field" value=""><span id="echo">0</span>
  <script>
    // What was PAINTED: sampled after each frame's callbacks and observers.
    const shown = (e) => e.dataset.stillNum !== undefined ? e.dataset.stillNum
      : e.childElementCount ? [...e.childNodes].map((n) => n.nodeType === 1 ? shown(n) : n.data).join('') : e.textContent;
    window.seen = {};
    window.watch = (id) => {
      const list = seen[id] = [];
      const ch = new MessageChannel();
      ch.port1.onmessage = () => {
        const t = shown(document.getElementById(id));
        if (list[list.length - 1] !== t) list.push(t);
      };
      const f = () => { ch.port2.postMessage(0); requestAnimationFrame(f); };
      f();
    };
    window.count = (id, to, write, ms = 1000) => {
      watch(id);
      const e = document.getElementById(id), t0 = performance.now();
      const f = () => {
        const p = Math.min(1, (performance.now() - t0) / ms);
        write(e, Math.round(to * (1 - (1 - p) * (1 - p))));
        if (p < 1) requestAnimationFrame(f);
      };
      requestAnimationFrame(f);
    };
  </script></body></html>`;

let server, baseURL;
test.beforeAll(async () => {
  server = http.createServer((_, res) => { res.setHeader('content-type', 'text/html'); res.end(PAGE); });
  await new Promise((r) => server.listen(0, () => r(undefined)));
  baseURL = 'http://localhost:' + /** @type {any} */ (server.address()).port;
});
test.afterAll(() => server.close());

async function load(page) {
  await page.addInitScript(() => {
    /** @type {any} */ (window).browser = {
      runtime: { sendMessage: () => Promise.resolve({}), onMessage: { addListener() {} }, getURL: (p) => p },
      storage: {
        local: { get: () => Promise.resolve({ enabled: true, allowlist: [] }) },
        onChanged: { addListener: (fn) => { /** @type {any} */ (window).__storageChanged = fn; } },
      },
    };
  });
  await page.goto(baseURL);
  await page.addScriptTag({ path: MAIN_WORLD_PATCH });
  await page.addScriptTag({ path: CONTENT_SCRIPT });
  await page.waitForTimeout(100);
}
const seen = (page, id) => page.evaluate((i) => /** @type {any} */ (window).seen[i], id);

test('a number that resets to 0 and counts back up never changes on screen', async ({ page }) => {
  await load(page);
  await page.evaluate(() => {
    const w = /** @type {any} */ (window);
    w.count('final', 48, (e, v) => { e.textContent = v; });
    w.count('five', 5, (e, v) => { e.textContent = v; }, 2000);
  });
  await page.waitForTimeout(2600);
  expect(await seen(page, 'final')).toEqual(['48']);
  expect(await seen(page, 'five')).toEqual(['5']);
});

test('a count from 0 lands on its final value in one step', async ({ page }) => {
  await load(page);
  await page.evaluate(() => {
    const w = /** @type {any} */ (window);
    w.count('zero', 1250, (e, v) => { e.innerText = v.toLocaleString('en-US'); });
    w.count('mixed', 350, (e, v) => { e.innerHTML = v + '<sup>+</sup>'; });
    w.count('wrapped', 640, (e, v) => { e.innerHTML = '<b>' + v + '</b>'; });
    w.count('node', 99, (e, v) => { e.firstChild.nodeValue = String(v); });
  });
  await page.waitForTimeout(1600);
  expect(await seen(page, 'zero')).toEqual(['0', '1,250']);
  expect(await seen(page, 'mixed')).toEqual(['0+', '350+']);
  expect(await seen(page, 'wrapped')).toEqual(['0', '640']);
  expect(await seen(page, 'node')).toEqual(['0', '99']);
});

test('a counter that reads its own text back still finishes', async ({ page }) => {
  await load(page);
  const height = () => page.evaluate(() => document.getElementById('readback').parentElement.offsetHeight);
  const before = await height();
  await page.evaluate(() => {
    const w = /** @type {any} */ (window);
    w.watch('readback');
    const e = document.getElementById('readback');
    const t = setInterval(() => {
      const n = Number(e.textContent) + 1;
      e.textContent = String(n);
      if (n >= 60) clearInterval(t);
    }, 20);
  });
  await page.waitForTimeout(900);
  expect(await page.evaluate(() => document.getElementById('readback').hasAttribute('data-still-num'))).toBe(true);
  expect(await height()).toBe(before);
  await page.waitForTimeout(1600);
  expect(await seen(page, 'readback')).toEqual(['0', '60']);
  expect(await page.evaluate(() => document.getElementById('readback').outerHTML)).toBe('<span id="readback">60</span>');
});

test('digits in separate elements land together', async ({ page }) => {
  await load(page);
  await page.evaluate(() => {
    /** @type {any} */ (window).count('digits', 742, (e, v) => {
      String(v).padStart(3, '0').split('').forEach((d, i) => {
        if (e.children[i].textContent !== d) e.children[i].textContent = d;
      });
    }, 1500);
  });
  await page.waitForTimeout(2400);
  expect(await seen(page, 'digits')).toEqual(['000', '742']);
});

test('a clock ticking once a second keeps ticking', async ({ page }) => {
  await load(page);
  await page.evaluate(() => {
    /** @type {any} */ (window).watch('clock');
    let n = 10;
    const t = setInterval(() => { document.getElementById('clock').textContent = String(++n); if (n === 13) clearInterval(t); }, 1000);
  });
  await page.waitForTimeout(3600);
  expect(await seen(page, 'clock')).toEqual(['10', '11', '12', '13']);
});

test('a number stepping four times a second is held too', async ({ page }) => {
  await load(page);
  await page.evaluate(() => {
    /** @type {any} */ (window).watch('ticker');
    let n = 0;
    const t = setInterval(() => { document.getElementById('ticker').textContent = String(++n); if (n === 12) clearInterval(t); }, 250);
  });
  await page.waitForTimeout(4200);
  const s = await seen(page, 'ticker');
  expect(s.length).toBeLessThanOrEqual(5); // the first steps establish the rhythm
  expect(s[s.length - 1]).toBe('12');
});

test('a number that never stops is refreshed about once a second', async ({ page }) => {
  await load(page);
  await page.evaluate(() => {
    const w = /** @type {any} */ (window);
    w.watch('endless');
    const e = document.getElementById('endless'), t0 = performance.now();
    const f = () => { e.textContent = ((performance.now() - t0) / 1000).toFixed(2); requestAnimationFrame(f); };
    f();
  });
  await page.waitForTimeout(4500);
  expect(await seen(page, 'endless')).toEqual(['0.00']);
  await page.waitForTimeout(4000);
  const n = (await seen(page, 'endless')).length - 1;
  expect(n).toBeGreaterThanOrEqual(2);
  expect(n).toBeLessThanOrEqual(5);
});

test('words, and numbers the user is typing, are not delayed', async ({ page }) => {
  await load(page);
  await page.evaluate(() => {
    const w = /** @type {any} */ (window);
    w.watch('words');
    w.watch('echo');
    document.getElementById('field').addEventListener('input', (e) => {
      document.getElementById('echo').textContent = /** @type {any} */ (e.target).value;
    });
    ['two', 'three', 'four'].forEach((s, i) => setTimeout(() => { document.getElementById('words').textContent = 'step ' + s; }, 100 * (i + 1)));
  });
  await page.type('#field', '123', { delay: 80 });
  await page.waitForTimeout(400);
  expect(await seen(page, 'words')).toEqual(['step one', 'step two', 'step three', 'step four']);
  expect(await seen(page, 'echo')).toEqual(['0', '1', '12', '123']);
});

test('turning Still off hands the page its own number at once', async ({ page }) => {
  await load(page);
  const r = await page.evaluate(() => {
    const w = /** @type {any} */ (window), e = document.getElementById('zero');
    e.textContent = '7';
    return Promise.resolve().then(() => {
      const held = e.textContent;
      w.__still.releaseAllNumbers();
      return [held, e.textContent];
    });
  });
  expect(r).toEqual(['0', '7']);
});

test('a number the page removed and drew again while one was held is not overwritten', async ({ page }) => {
  await load(page);
  const text = await page.evaluate(async () => {
    const el = document.getElementById('five');
    const later = () => new Promise((r) => setTimeout(r, 30));
    el.textContent = '6'; await later();
    el.textContent = ''; await later();
    el.append('9');
    await new Promise((r) => setTimeout(r, 1500));
    return el.textContent;
  });
  expect(text).toBe('9');
});
