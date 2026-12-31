// @ts-check
// Loading indicators, in the shapes MIT Atlas uses: a GIF set as a CSS
// background by a class (jQuery-style show/insert/toggle), and an endlessly
// sweeping CSS progress bar. A loader exists precisely while the page is busy,
// so blocking it must not wait for browser idle time — these tests keep the
// page busy and check what each FRAME would paint, not just the end state.
const { test, expect } = require('@playwright/test');
const fs = require('fs');
const http = require('http');
const path = require('path');

const CONTENT_SCRIPT = path.resolve(__dirname, '..', 'web-extension', 'content.js');
const GIF = fs.readFileSync(path.join(__dirname, 'fixtures', 'animated.gif'));
const PNG = fs.readFileSync(path.join(__dirname, 'fixtures', 'static.png'));

const CSS = `
  .loader-img { width: 100px; height: 100px; background: url(/loader.gif) center no-repeat; }
  .loader-img-input { background: url(/loader.gif) right no-repeat; }
  .busy .status { background-image: url(/loader.gif); }
  .done-icon { width: 20px; height: 20px; background-image: url(/static.png); }
  .linear-loader-container { position: relative; width: 400px; height: 4px; overflow: hidden; }
  .linear-progress-bar { position: absolute; height: 4px; background: #06c; left: 0; width: 40%;
    animation: indeterminate-scan 1.5s infinite linear; }
  @keyframes indeterminate-scan { from { left: -40%; width: 40%; } to { left: 100%; width: 60%; } }
`;
const PAGE = `<!doctype html><html><head><style>${CSS}</style></head><body>
  <div id="host"></div>
  <div id="plain">text</div>
  <input id="field" value="x">
  <div id="panel"><span class="status" id="status">s</span></div>
</body></html>`;
// The content script goes in the markup here so that it runs at document start,
// ahead of the stylesheet, as it does in the extension.
const LATE_SHEET_PAGE = `<!doctype html><html><head><script src="/content.js"></script><link rel="stylesheet" href="/late.css"></head><body>
  <div class="loader-img" id="initial"></div>
  <img src="/never" alt="">
</body></html>`;

let server, base;
test.beforeAll(async () => {
  server = http.createServer((req, res) => {
    const send = (type, body) => { res.writeHead(200, { 'Content-Type': type }); res.end(body); };
    if (req.url === '/loader.gif') return send('image/gif', GIF);
    if (req.url === '/static.png') return send('image/png', PNG);
    if (req.url === '/content.js') return send('text/javascript', fs.readFileSync(CONTENT_SCRIPT));
    if (req.url === '/late.css') return setTimeout(() => send('text/css', CSS), 300);
    if (req.url === '/never') return; // holds back window 'load'
    if (req.url === '/late') return send('text/html', LATE_SHEET_PAGE);
    return send('text/html', PAGE);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', () => r(null)));
  base = `http://127.0.0.1:${/** @type {any} */ (server.address()).port}`;
});
test.afterAll(() => { server.closeAllConnections(); server.close(); });

async function mockApi(page, state = { enabled: true, allowlist: [] }) {
  await page.addInitScript((s) => {
    /** @type {any} */ (window).browser = {
      storage: { local: { get(_k, cb) { cb(s); }, set() {} } },
      runtime: {
        onMessage: { addListener() {} },
        sendMessage() { return Promise.resolve(); },
        getURL(p) { return '/' + p; },
      },
    };
  }, state);
}

async function open(page, state) {
  await mockApi(page, state);
  await page.goto(base + '/');
  await page.addScriptTag({ path: CONTENT_SCRIPT });
  await page.waitForTimeout(300); // let the first scans negative-cache everything
}

// Starve requestIdleCallback, run `change`, and count frames in which `sel`
// would paint the GIF.
function gifFrames(page, sel, change) {
  return page.evaluate(async ({ sel, change }) => {
    window.requestIdleCallback = () => 0;
    let shown = 0, frames = 0;
    new Function(change)();
    await new Promise((resolve) => {
      const tick = () => {
        const el = document.querySelector(sel);
        if (el && getComputedStyle(el).backgroundImage.includes('.gif')) shown++;
        if (++frames < 12) requestAnimationFrame(tick); else resolve(null);
      };
      requestAnimationFrame(tick);
    });
    return shown;
  }, { sel, change });
}

test.describe('loading indicators', () => {
  test('an inserted GIF-background loader never paints, even on a busy page', async ({ page }) => {
    await open(page);
    expect(await gifFrames(page, '.loader-img',
      `document.getElementById('host').innerHTML = '<div><div class="loader-img"></div></div>'`)).toBe(0);
  });

  test('a loader class added to an existing element never paints', async ({ page }) => {
    await open(page);
    expect(await gifFrames(page, '#plain',
      `document.getElementById('plain').className = 'loader-img'`)).toBe(0);
  });

  test('a loader inside an input field never paints', async ({ page }) => {
    await open(page);
    expect(await gifFrames(page, '#field',
      `document.getElementById('field').className = 'loader-img-input'`)).toBe(0);
  });

  test('a loader switched on by an ancestor class never paints', async ({ page }) => {
    await open(page);
    expect(await gifFrames(page, '#status',
      `document.getElementById('panel').className = 'busy'`)).toBe(0);
  });

  test('a GIF background written inline later never paints', async ({ page }) => {
    await open(page);
    expect(await gifFrames(page, '#plain',
      `document.getElementById('plain').style.backgroundImage = 'url(/loader.gif)'`)).toBe(0);
  });

  test('a loader in the initial HTML is blocked when its stylesheet arrives, before window load', async ({ page }) => {
    await mockApi(page);
    await page.goto(base + '/late', { waitUntil: 'commit' });
    await page.waitForFunction(() => {
      const el = document.getElementById('initial');
      return el && el.dataset.stillBg === 'blocked';
    }, null, { timeout: 5000 });
    expect(await page.evaluate(() => document.readyState)).not.toBe('complete');
  });

  test('an element that swaps its loader for a static icon shows the icon', async ({ page }) => {
    await open(page);
    await page.evaluate(() => { document.getElementById('plain').className = 'loader-img'; });
    await page.waitForTimeout(100);
    await page.evaluate(() => { document.getElementById('plain').className = 'done-icon'; });
    await page.waitForTimeout(100);
    const bg = await page.$eval('#plain', (el) => getComputedStyle(el).backgroundImage);
    expect(bg).toContain('static.png');
  });

  test('the sweeping progress bar holds still', async ({ page }) => {
    await open(page);
    const positions = await page.evaluate(async () => {
      document.getElementById('host').innerHTML =
        '<div class="linear-loader-container"><div class="linear-progress-bar"></div></div>';
      const bar = document.querySelector('.linear-progress-bar');
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const seen = new Set();
      for (let i = 0; i < 20; i++) {
        await new Promise((r) => requestAnimationFrame(r));
        const cs = getComputedStyle(bar);
        seen.add(cs.left + '/' + cs.width);
      }
      return [...seen];
    });
    expect(positions.length).toBe(1);
  });

  test('loaders are left alone on an allowlisted site', async ({ page }) => {
    await open(page, { enabled: true, allowlist: ['127.0.0.1'] });
    expect(await gifFrames(page, '.loader-img',
      `document.getElementById('host').innerHTML = '<div class="loader-img"></div>'`)).toBeGreaterThan(0);
  });

  test('a background the page set after the block survives a later class change', async ({ page }) => {
    await open(page);
    const bg = await page.evaluate(async () => {
      const el = /** @type {any} */ (document.getElementById('plain'));
      const later = () => new Promise((r) => setTimeout(r, 50));
      el.style.backgroundImage = 'url(/loader.gif)'; await later();
      const blocked = getComputedStyle(el).backgroundImage;
      el.style.backgroundImage = 'url(/static.png)'; await later();
      el.className = 'finished'; await later();
      return [blocked, getComputedStyle(el).backgroundImage];
    });
    expect(bg[0]).toBe('none');
    expect(bg[1]).toContain('static.png');
  });
});
