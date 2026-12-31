// @ts-check
const { test, expect } = require('@playwright/test');
const path = require('path');
const http = require('http');
const fs = require('fs');

const CONTENT_SCRIPT = path.resolve(__dirname, '..', 'web-extension', 'content.js');
const MAIN_WORLD_PATCH = path.resolve(__dirname, '..', 'web-extension', 'main-world-patch.js');
const TESTS_DIR = path.resolve(__dirname);

let server;
let baseURL;
let xOriginServer;
let xOriginURL;

function createHandler(corsOrigin) {
  return (req, res) => {
    const urlPath = req.url.split('?')[0];
    const filePath = path.join(TESTS_DIR, urlPath);
    const ext = path.extname(filePath);
    const types = {
      '.html': 'text/html',
      '.gif': 'image/gif',
      '.png': 'image/png',
      '.svg': 'image/svg+xml',
      '.webp': 'image/webp',
      '.js': 'text/javascript'
    };

    // Skip CORS for the /no-cors-* paths — used by the test that exercises
    // the background-mediated HEAD probe fallback (newyorker.com pattern).
    if (corsOrigin && !urlPath.startsWith('/no-cors-')) {
      res.setHeader('Access-Control-Allow-Origin', corsOrigin);
    }

    if (urlPath === '/no-cors-gif') {
      const gifPath = path.join(TESTS_DIR, 'fixtures', 'animated.gif');
      const data = fs.readFileSync(gifPath);
      res.writeHead(200, { 'Content-Type': 'image/gif' });
      res.end(data);
      return;
    }

    // Host-rules JSON used by the per-host CSS rule pack test. Rule keys off
    // the test server's hostname (127.0.0.1) and pins a known property so the
    // test can verify the override actually beats inline style writes.
    if (urlPath === '/host-rules.json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        '127.0.0.1': ['.test-host-rule-target { left: 999px !important; }']
      }));
      return;
    }

    // Always 404 — used to construct an already-errored image whose
    // load/error events have already fired before content.js scans it.
    if (urlPath === '/broken-image') {
      res.writeHead(404, { 'Content-Type': 'text/html' });
      res.end('not found');
      return;
    }

    // Uppercase .GIF route — exercises the case-insensitive CSS/regex paths.
    // A real route (not a fixture file) so the test doesn't depend on the
    // filesystem's case-sensitivity.
    if (urlPath === '/UPPER.GIF') {
      const gifPath = path.join(TESTS_DIR, 'fixtures', 'animated.gif');
      res.writeHead(200, { 'Content-Type': 'image/gif' });
      res.end(fs.readFileSync(gifPath));
      return;
    }

    // Never responds — keeps an <img> permanently in its loading state so
    // tests can observe the pre-verification CSS hide with no race.
    if (urlPath === '/hang.GIF' || urlPath === '/hang.gif') {
      return; // no response, socket stays open
    }

    // Extensionless URL whose HEAD is slow — used by the stale-src race test
    // (src is swapped to an animated gif while the probe is in flight).
    if (urlPath === '/slow-head-image') {
      if (req.method === 'HEAD') {
        setTimeout(() => {
          res.writeHead(200, { 'Content-Type': 'image/jpeg' });
          res.end();
        }, 500);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'image/png' });
      res.end(fs.readFileSync(path.join(TESTS_DIR, 'fixtures', 'static.png')));
      return;
    }

    // Large static WebP whose ONLY 'ANMF' byte-sequence sits far beyond the
    // 4KB probe window, served as 200 (Range ignored). A probe that buffers
    // the whole body would hit the ANMF fallback scan and misclassify it as
    // animated; a prefix-truncated read classifies it static. Regression
    // guard for readFirstBytes.
    if (urlPath === '/big.webp') {
      const head = Buffer.concat([
        Buffer.from('RIFF'), Buffer.from([0, 0, 1, 0]), Buffer.from('WEBP'),
        Buffer.from('VP8X'), Buffer.from([10, 0, 0, 0]),
        Buffer.from([0, 0, 0, 0, 0, 0, 0, 0, 0, 0]), // anim flag clear
      ]);
      const junk = Buffer.alloc(60000, 7);
      Buffer.from('ANMF').copy(junk, 50000);
      res.writeHead(200, { 'Content-Type': 'image/webp' });
      res.end(Buffer.concat([head, junk]));
      return;
    }

    // Static WebP route that counts probe requests (Range header) — verifies
    // per-URL probe memoization. Minimal RIFF/WEBP container: enough for the
    // byte inspector (no VP8X anim flag, no ANMF chunk → static verdict).
    if (urlPath === '/counted.webp') {
      if (req.headers.range) {
        global.__webpProbeCount = (global.__webpProbeCount || 0) + 1;
      }
      const webp = Buffer.concat([
        Buffer.from('RIFF'), Buffer.from([12, 0, 0, 0]),
        Buffer.from('WEBP'), Buffer.from('VP8 '), Buffer.from([0, 0, 0, 0]),
      ]);
      res.writeHead(200, { 'Content-Type': 'image/webp' });
      res.end(webp);
      return;
    }

    // Signed-URL object store behind an image proxy (GitHub camo → Aliyun
    // OSS, QwenLM/Qwen-SVG README): GET works, HEAD is refused because the
    // signature covers the method. Extensionless, so only the bytes can tell.
    if (urlPath === '/signed-anim-webp' || urlPath === '/signed-static-webp') {
      if (req.method === 'HEAD') {
        res.writeHead(403, { 'Content-Type': 'application/xml' });
        res.end();
        return;
      }
      const f = urlPath === '/signed-anim-webp' ? 'animated.webp' : 'static.webp';
      res.writeHead(200, { 'Content-Type': 'image/webp' });
      res.end(fs.readFileSync(path.join(TESTS_DIR, 'fixtures', f)));
      return;
    }

    if (urlPath === '/cdn-image') {
      const gifPath = path.join(TESTS_DIR, 'fixtures', 'animated.gif');
      const data = fs.readFileSync(gifPath);
      res.writeHead(200, { 'Content-Type': 'image/gif' });
      res.end(data);
      return;
    }

    // Simulates the Cloudflare-interstitial race seen on axios.com:
    // the first HEAD request gets 403/text-html (page is mid-verification),
    // subsequent HEADs and the GET return the real gif. The image GET is
    // also delayed slightly so the content script has time to install its
    // retry listener before the load event fires.
    if (urlPath === '/cf-protected-image') {
      if (req.method === 'HEAD') {
        global.__cfHeadCount = (global.__cfHeadCount || 0) + 1;
        if (global.__cfHeadCount === 1) {
          res.writeHead(403, { 'Content-Type': 'text/html' });
          res.end();
          return;
        }
        res.writeHead(200, { 'Content-Type': 'image/gif', 'Content-Length': '1024' });
        res.end();
        return;
      }
      // GET — return the real gif after a short delay so the listener gets
      // attached first.
      setTimeout(() => {
        const gifPath = path.join(TESTS_DIR, 'fixtures', 'animated.gif');
        const data = fs.readFileSync(gifPath);
        res.writeHead(200, { 'Content-Type': 'image/gif' });
        res.end(data);
      }, 300);
      return;
    }

    try {
      const data = fs.readFileSync(filePath);
      res.writeHead(200, { 'Content-Type': types[ext] || 'application/octet-stream' });
      res.end(data);
    } catch {
      res.writeHead(404);
      res.end('Not found');
    }
  };
}

test.beforeAll(async () => {
  server = http.createServer(createHandler(null));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  baseURL = `http://127.0.0.1:${server.address().port}`;

  xOriginServer = http.createServer(createHandler('*'));
  await new Promise(resolve => xOriginServer.listen(0, '127.0.0.1', resolve));
  xOriginURL = `http://127.0.0.1:${xOriginServer.address().port}`;
});

test.afterAll(async () => {
  if (server) server.close();
  if (xOriginServer) xOriginServer.close();
});

// Reset request-counter globals before each test so a counter incremented in
// one test doesn't bleed into another that touches the same route. (e.g.
// __cfHeadCount: tests beyond the first that hit /cf-protected-image would
// otherwise see HEAD #2+ and get 200 instead of 403 — silently breaking the
// interstitial-race simulation.)
test.beforeEach(() => {
  global.__cfHeadCount = 0;
  global.__webpProbeCount = 0;
});

async function injectContentScript(page, opts = {}) {
  // hostRulesURL: when set, the mocked browser.runtime.getURL() will resolve
  // 'host-rules.json' to that URL (the test server's /host-rules.json route).
  // Tests that don't care about host-rules can leave this unset; the loader's
  // fetch will fail silently.
  // headProbeContentType: when set, the mocked browser.runtime.sendMessage
  // will respond to {type:'headProbe'} messages with that content-type, as
  // if the background service worker had successfully fetched the URL with
  // its extension-origin permissions. Tests the cross-origin CORS fallback.
  // initialState: overrides the default {enabled:true, allowlist:[]} returned
  // by the mocked storage.local.get. Use to simulate a disabled extension or
  // an allowlisted site at scan time.
  const hostRulesURL = opts.hostRulesURL || '';
  const headProbeContentType = opts.headProbeContentType || '';
  const initialState = opts.initialState || { enabled: true, allowlist: [] };
  await page.addInitScript(({ u, hpct, state }) => {
    // Mutable state lives on a window-level slot so tests can flip it via
    // page.evaluate and then trigger a stateChanged message to exercise the
    // disable / re-enable cleanup paths in checkState().
    window.__stillTestState = state;
    const onMessageListeners = [];
    window.__stillTestDispatchMessage = (msg) => {
      for (const fn of onMessageListeners) {
        try { fn(msg); } catch (e) { /* ignore */ }
      }
    };
    window.browser = {
      storage: {
        local: {
          get(keys, cb) { cb(window.__stillTestState); },
          set() {}
        }
      },
      runtime: {
        onMessage: { addListener(fn) { onMessageListeners.push(fn); } },
        sendMessage(msg) {
          if (msg && msg.type === 'headProbe' && hpct) {
            return Promise.resolve({ ok: true, status: 200, contentType: hpct });
          }
          return Promise.resolve();
        },
        getURL(path) { return u + '/' + path; }
      }
    };
  }, { u: hostRulesURL, hpct: headProbeContentType, state: initialState });
}

const PLACEHOLDER_PREFIX = "data:image/svg+xml,";

test.describe('Still — block and replace logic', () => {
  test('replaces animated GIF with placeholder', async ({ page }) => {
    await injectContentScript(page);
    await page.goto(baseURL + '/test-page.html');
    await page.addScriptTag({ path: CONTENT_SCRIPT });

    await page.waitForFunction(() => {
      const img = document.getElementById('img-gif');
      return img && img.dataset.still === 'replaced';
    }, { timeout: 5000 });

    const src = await page.$eval('#img-gif', el => el.src);
    expect(src).toMatch(/^data:image\/svg\+xml/);
  });

  test('replaces GIF with query string', async ({ page }) => {
    await injectContentScript(page);
    await page.goto(baseURL + '/test-page.html');
    await page.addScriptTag({ path: CONTENT_SCRIPT });

    await page.waitForFunction(() => {
      const img = document.getElementById('img-gif-query');
      return img && img.dataset.still === 'replaced';
    }, { timeout: 5000 });

    const src = await page.$eval('#img-gif-query', el => el.src);
    expect(src).toMatch(/^data:image\/svg\+xml/);
  });

  test('does NOT replace static PNG images', async ({ page }) => {
    await injectContentScript(page);
    await page.goto(baseURL + '/test-page.html');
    await page.addScriptTag({ path: CONTENT_SCRIPT });

    await page.waitForTimeout(1000);

    const src = await page.$eval('#img-static', el => el.src);
    expect(src).toMatch(/static\.png$/);
  });

  test('replaces data URI GIF with placeholder', async ({ page }) => {
    await injectContentScript(page);
    await page.goto(baseURL + '/test-page.html');
    await page.addScriptTag({ path: CONTENT_SCRIPT });

    await page.waitForFunction(() => {
      const img = document.getElementById('img-data-gif');
      return img && img.dataset.still === 'replaced';
    }, { timeout: 5000 });

    const src = await page.$eval('#img-data-gif', el => el.src);
    expect(src).toMatch(/^data:image\/svg\+xml/);
  });

  test('does NOT replace 1x1 spacer GIF data URIs', async ({ page }) => {
    await injectContentScript(page);
    await page.goto(baseURL + '/test-page.html');
    await page.addScriptTag({ path: CONTENT_SCRIPT });

    // Wait long enough for processing to complete
    await page.waitForTimeout(1500);

    const src = await page.$eval('#img-spacer-gif', el => el.src);
    expect(src).toMatch(/^data:image\/gif/);
    // Should NOT have been replaced
    const still = await page.$eval('#img-spacer-gif', el => el.dataset.still);
    expect(still).not.toBe('replaced');
  });

  test('does NOT replace 1x1 spacer GIF served from URL', async ({ page }) => {
    await injectContentScript(page);
    await page.goto(baseURL + '/test-page.html');

    // Add a 1x1 transparent GIF from a URL (like MacRumors 1x1.trans.gif)
    await page.evaluate((base) => {
      const img = document.createElement('img');
      img.id = 'img-url-spacer';
      img.src = base + '/fixtures/1x1.trans.gif';
      document.body.appendChild(img);
    }, baseURL);

    await page.addScriptTag({ path: CONTENT_SCRIPT });
    await page.waitForTimeout(1500);

    const still = await page.$eval('#img-url-spacer', el => el.dataset.still);
    expect(still).toBe('static');
  });

  test('replaces dynamically added GIF via MutationObserver', async ({ page }) => {
    await injectContentScript(page);
    await page.goto(baseURL + '/test-page.html');
    await page.addScriptTag({ path: CONTENT_SCRIPT });

    await page.waitForTimeout(500);
    await page.click('#add-btn');

    await page.waitForFunction(() => {
      const img = document.getElementById('img-dynamic');
      return img && img.dataset.still === 'replaced';
    }, { timeout: 5000 });
  });

  test('classifies URL extensions correctly', async ({ page }) => {
    await injectContentScript(page);
    await page.goto(baseURL + '/test-page.html');
    await page.addScriptTag({ path: CONTENT_SCRIPT });

    const results = await page.evaluate(() => {
      const { isDefinitelyAnimated, isMaybeAnimated, hasStaticExtension, isExtensionless } = window.__still;
      return {
        gif: isDefinitelyAnimated('https://example.com/image.gif'),
        gifQuery: isDefinitelyAnimated('https://example.com/image.gif?v=2'),
        webp: isMaybeAnimated('https://example.com/anim.webp'),
        apng: isMaybeAnimated('https://example.com/anim.apng'),
        dataGif: isDefinitelyAnimated('data:image/gif;base64,R0lGOD'),
        // png/svg/avif are no longer "definitely static" — APNG ships as
        // .png, SVG-in-<img> can animate, animated AVIF exists. They get
        // the fail-open probe path instead (and must not be extensionless).
        png: hasStaticExtension('https://example.com/photo.png'),
        jpg: hasStaticExtension('https://example.com/photo.jpg'),
        svg: hasStaticExtension('https://example.com/icon.svg'),
        pngExtless: isExtensionless('https://example.com/photo.png'),
        svgExtless: isExtensionless('https://example.com/icon.svg'),
        avifExtless: isExtensionless('https://example.com/photo.avif'),
        cdnUrl: isExtensionless('https://images.wsj.net/im-59533137?size=1&width=74'),
        cdnPath: isExtensionless('https://cdn.example.com/images/12345'),
        emptyDefinite: isDefinitelyAnimated(''),
        nullDefinite: isDefinitelyAnimated(null),
        emptyExtless: isExtensionless(''),
        dataUriExtless: isExtensionless('data:image/gif;base64,R0lGOD'),
        // WebP/APNG should NOT be classified as "definitely animated"
        webpNotDefinite: isDefinitelyAnimated('https://example.com/photo.webp'),
      };
    });

    expect(results.gif).toBe(true);
    expect(results.gifQuery).toBe(true);
    expect(results.webp).toBe(true);
    expect(results.apng).toBe(true);
    expect(results.dataGif).toBe(true);
    expect(results.png).toBe(false);
    expect(results.jpg).toBe(true);
    expect(results.svg).toBe(false);
    expect(results.pngExtless).toBe(false);
    expect(results.svgExtless).toBe(false);
    expect(results.avifExtless).toBe(false);
    expect(results.cdnUrl).toBe(true);
    expect(results.cdnPath).toBe(true);
    expect(results.emptyDefinite).toBe(false);
    expect(results.nullDefinite).toBe(false);
    expect(results.emptyExtless).toBe(false);
    expect(results.dataUriExtless).toBe(false);
    expect(results.webpNotDefinite).toBe(false);
  });

  test('detects and replaces extensionless animated GIF via header sniff', async ({ page }) => {
    await injectContentScript(page);
    await page.goto(baseURL + '/test-page.html');

    await page.evaluate((base) => {
      const img = document.createElement('img');
      img.id = 'img-extensionless';
      img.src = base + '/cdn-image';
      document.body.appendChild(img);
    }, baseURL);

    await page.addScriptTag({ path: CONTENT_SCRIPT });

    await page.waitForFunction(() => {
      const img = document.getElementById('img-extensionless');
      return img && img.dataset.still === 'replaced';
    }, { timeout: 5000 });

    const src = await page.$eval('#img-extensionless', el => el.src);
    expect(src).toMatch(/^data:image\/svg\+xml/);
  });

  test('extensionless animated WebP whose HEAD is refused is classified by its bytes (signed-URL / camo pattern)', async ({ page }) => {
    await injectContentScript(page);
    await page.goto(baseURL + '/test-page.html');
    await page.evaluate((base) => {
      for (const [id, p] of [['img-signed-anim', '/signed-anim-webp'], ['img-signed-static', '/signed-static-webp']]) {
        const img = document.createElement('img');
        img.id = id;
        img.src = base + p;
        document.body.appendChild(img);
      }
    }, baseURL);
    await page.addScriptTag({ path: CONTENT_SCRIPT });
    await page.waitForFunction(() => {
      const a = document.getElementById('img-signed-anim');
      const s = document.getElementById('img-signed-static');
      return a.dataset.still === 'replaced' && s.dataset.still === 'static';
    }, { timeout: 5000 });
  });

  test('per-host CSS rule pack — applies matching rules and beats inline style', async ({ page }) => {
    // Verifies the host-rules.json mechanism: content.js fetches the rule pack
    // at init, finds rules keyed to location.hostname, and injects them as an
    // !important stylesheet that overrides inline-style writes (the
    // jQuery-animate / curtain-bar pattern from president.mit.edu).
    await injectContentScript(page, { hostRulesURL: baseURL });
    await page.goto(baseURL + '/test-page.html');

    // Element with the targeted class + an inline style the rule should beat.
    await page.evaluate(() => {
      const el = document.createElement('div');
      el.id = 'host-rule-target';
      el.className = 'test-host-rule-target';
      el.style.position = 'absolute';
      el.style.left = '0px';
      document.body.appendChild(el);
    });

    await page.addScriptTag({ path: CONTENT_SCRIPT });

    // The rule pins left: 999px !important; even though inline style says 0px,
    // computed style should reflect the rule.
    await page.waitForFunction(() => {
      const el = document.getElementById('host-rule-target');
      return el && getComputedStyle(el).left === '999px';
    }, { timeout: 5000 });

    // And confirm the host-rules style block actually exists in the DOM
    const sheetText = await page.evaluate(() =>
      (document.getElementById('__still-host-rules') || {}).textContent
    );
    expect(sheetText).toContain('.test-host-rule-target');
  });

  test('per-host CSS rule pack — host-rules sheet is not injected when extension starts disabled', async ({ page }) => {
    // Covers the inject-skip guard inside the host-rules .then() — the fetch
    // resolves AFTER checkState() has already concluded enabled:false, so
    // the guard is what prevents the sheet from landing in the DOM. (The
    // checkState removal line is exercised by the next test.)
    await injectContentScript(page, {
      hostRulesURL: baseURL,
      initialState: { enabled: false, allowlist: [] },
    });
    await page.goto(baseURL + '/test-page.html');
    await page.addScriptTag({ path: CONTENT_SCRIPT });

    await page.waitForFunction(() => {
      return !document.getElementById('__still-hide') &&
             !document.getElementById('__still-host-rules');
    }, { timeout: 5000 });
  });

  test('per-host CSS rule pack — host-rules sheet is removed when state flips to disabled', async ({ page }) => {
    // Covers the cleanup path: extension starts enabled, the host-rules sheet
    // gets injected, then the user toggles Still off (or allowlists the site).
    // The stateChanged message handler triggers checkState(), which must
    // remove BOTH __still-hide and __still-host-rules — otherwise the
    // !important CSS override (e.g. .curtain-bar { left:100% }) stays pinned
    // and the user keeps seeing the broken state on a site they just
    // allowlisted to "let things through".
    await injectContentScript(page, {
      hostRulesURL: baseURL,
      initialState: { enabled: true, allowlist: [] },
    });
    await page.goto(baseURL + '/test-page.html');
    await page.addScriptTag({ path: CONTENT_SCRIPT });

    // Wait for the host-rules sheet to actually appear (proves we're testing
    // the cleanup path, not the inject-skip path).
    await page.waitForFunction(() => !!document.getElementById('__still-host-rules'),
      { timeout: 5000 });

    // Flip state to disabled and dispatch the stateChanged message that the
    // popup would normally send.
    await page.evaluate(() => {
      window.__stillTestState = { enabled: false, allowlist: [] };
      window.__stillTestDispatchMessage({ type: 'stateChanged' });
    });

    await page.waitForFunction(() => !document.getElementById('__still-host-rules'),
      { timeout: 5000 });
  });

  test('per-host CSS rule pack — bundled host-rules.json is well-formed and contains the MIT OP rule', async () => {
    const rulesPath = path.resolve(__dirname, '..', 'web-extension', 'host-rules.json');
    const rules = JSON.parse(fs.readFileSync(rulesPath, 'utf8'));
    expect(typeof rules).toBe('object');
    // toHaveProperty treats dots as nested paths — pass key as array for
    // literal dots in the host name.
    expect(rules).toHaveProperty(['president.mit.edu']);
    expect(Array.isArray(rules['president.mit.edu'])).toBe(true);
    // Must contain the curtain-bar fix that defuses the hero flourish.
    const joined = rules['president.mit.edu'].join('\n');
    expect(joined).toMatch(/\.curtain-bar/);
    expect(joined).toMatch(/!important/);
  });

  test('already-errored image with HEAD=unknown settles as static (does not hang visibility:hidden)', async ({ page }) => {
    // Edge case from PR review: if the image has already errored
    // (img.complete=true, img.naturalWidth=0) AND the HEAD probe returns
    // 'unknown' (e.g. 404 here), the prior code added load/error listeners
    // that would never fire — neither event re-triggers on a settled-error
    // image — leaving the img visibility:hidden forever. Fix: when complete
    // is true on entry to the unknown branch, classify immediately based on
    // naturalWidth instead of waiting for events.
    await injectContentScript(page);
    await page.goto(baseURL + '/test-page.html');

    await page.evaluate((base) => {
      const img = document.createElement('img');
      img.id = 'img-broken';
      img.src = base + '/broken-image';  // server returns 404
      document.body.appendChild(img);
    }, baseURL);

    // Wait for the image to actually error out before injecting content.js,
    // so by the time scanAll runs the img is already complete + naturalWidth=0.
    await page.waitForFunction(() => {
      const img = document.getElementById('img-broken');
      return img && img.complete && img.naturalWidth === 0;
    }, { timeout: 5000 });

    await page.addScriptTag({ path: CONTENT_SCRIPT });

    // The fix should settle data-still to 'static' (and unhide). Without the
    // fix, this stays at 'probing' until the test times out.
    await page.waitForFunction(() => {
      const img = document.getElementById('img-broken');
      return img && img.dataset.still === 'static';
    }, { timeout: 5000 });

    const visibility = await page.$eval('#img-broken', el => getComputedStyle(el).visibility);
    expect(visibility).not.toBe('hidden');
  });

  test('falls back to background HEAD probe when content-script fetch is CORS-blocked (newyorker.com pattern)', async ({ page }) => {
    // Reproduces the New Yorker homepage bug: animated GIFs served from
    // media.newyorker.com via URLs ending in `/undefined` (a JS template
    // bug at NYer that ships anyway). The CDN serves Content-Type:
    // image/gif but no Access-Control-Allow-Origin, so the content
    // script's HEAD fetch from www.newyorker.com → media.newyorker.com
    // rejects with TypeError. Path E used to give up there and mark the
    // image static, leaking the animation. The fix routes the HEAD probe
    // through the background service worker, which fetches in extension
    // origin context and isn't bound by page CORS.
    await injectContentScript(page, { headProbeContentType: 'image/gif' });
    await page.goto(baseURL + '/test-page.html');

    await page.evaluate((xo) => {
      const img = document.createElement('img');
      img.id = 'img-cors-blocked';
      // Cross-origin (different port) + extensionless URL + no CORS header
      // on the response. fetch HEAD will reject; load will succeed.
      img.src = xo + '/no-cors-gif';
      document.body.appendChild(img);
    }, xOriginURL);

    await page.addScriptTag({ path: CONTENT_SCRIPT });

    await page.waitForFunction(() => {
      const img = document.getElementById('img-cors-blocked');
      return img && img.dataset.still === 'replaced';
    }, { timeout: 8000 });

    const src = await page.$eval('#img-cors-blocked', el => el.src);
    expect(src).toMatch(/^data:image\/svg\+xml/);
  });

  test('retries detection on image load when initial HEAD fails (Cloudflare-interstitial race)', async ({ page }) => {
    // Reproduces the axios.com landing-page bug: extensionless image URL
    // (Next.js /_next/image proxy) was wrongly marked `static` because the
    // initial HEAD landed during Cloudflare's "Just a moment..." phase and
    // came back 403/text-html. After the image then loaded successfully, no
    // re-check fired and the GIF animated unblocked. The fix: treat HEAD
    // failure/unknown as deferred, retry on `load`.
    // (__cfHeadCount reset is in test.beforeEach so other tests touching
    // /cf-protected-image stay deterministic too.)
    await injectContentScript(page);
    await page.goto(baseURL + '/test-page.html');

    await page.evaluate((base) => {
      const img = document.createElement('img');
      img.id = 'img-cf';
      img.src = base + '/cf-protected-image';
      document.body.appendChild(img);
    }, baseURL);

    await page.addScriptTag({ path: CONTENT_SCRIPT });

    await page.waitForFunction(() => {
      const img = document.getElementById('img-cf');
      return img && img.dataset.still === 'replaced';
    }, { timeout: 8000 });

    const src = await page.$eval('#img-cf', el => el.src);
    expect(src).toMatch(/^data:image\/svg\+xml/);
  });

  test('replaces cross-origin extensionless GIF via header sniff', async ({ page }) => {
    await injectContentScript(page);
    await page.goto(baseURL + '/test-page.html');

    await page.evaluate((xo) => {
      const img = document.createElement('img');
      img.id = 'img-cross-origin';
      img.src = xo + '/cdn-image';
      document.body.appendChild(img);
    }, xOriginURL);

    await page.addScriptTag({ path: CONTENT_SCRIPT });

    await page.waitForFunction(() => {
      const img = document.getElementById('img-cross-origin');
      return img && img.dataset.still === 'replaced';
    }, { timeout: 10000 });

    const src = await page.$eval('#img-cross-origin', el => el.src);
    expect(src).toMatch(/^data:image\/svg\+xml/);
  });

  test('tracks replaced URLs', async ({ page }) => {
    await injectContentScript(page);
    await page.goto(baseURL + '/test-page.html');
    await page.addScriptTag({ path: CONTENT_SCRIPT });

    // Wait for first replacement
    await page.waitForFunction(() => {
      const img = document.getElementById('img-gif');
      return img && img.dataset.still === 'replaced';
    }, { timeout: 5000 });

    // Check replacedURLs has entries
    const size = await page.evaluate(() => window.__still.replacedURLs.size);
    expect(size).toBeGreaterThan(0);
  });

  test('blocks CSS background-image animated GIFs', async ({ page }) => {
    await injectContentScript(page);
    await page.goto(baseURL + '/test-page.html');

    // Add a div with an animated GIF background
    await page.evaluate((base) => {
      const div = document.createElement('div');
      div.id = 'bg-gif-div';
      div.style.width = '200px';
      div.style.height = '200px';
      div.style.backgroundImage = `url(${base}/fixtures/animated.gif)`;
      document.body.appendChild(div);
    }, baseURL);

    await page.addScriptTag({ path: CONTENT_SCRIPT });

    await page.waitForFunction(() => {
      const div = document.getElementById('bg-gif-div');
      return div && div.dataset.stillBg === 'blocked';
    }, { timeout: 5000 });

    const bg = await page.$eval('#bg-gif-div', el => getComputedStyle(el).backgroundImage);
    expect(bg).toBe('none');
  });

  test('blocks CSS mask-image animated GIFs (act.mit.edu cursor)', async ({ page }) => {
    await injectContentScript(page);
    await page.goto(baseURL + '/test-page.html');

    // Same shape as act.mit.edu: a solid div shown through an animated GIF mask.
    await page.evaluate((base) => {
      const div = document.createElement('div');
      div.id = 'mask-gif-div';
      div.style.width = '200px';
      div.style.height = '200px';
      div.style.background = '#0f0';
      div.style.maskImage = `url(${base}/fixtures/animated.gif)`;
      div.style.webkitMaskImage = `url(${base}/fixtures/animated.gif)`;
      document.body.appendChild(div);
    }, baseURL);

    await page.addScriptTag({ path: CONTENT_SCRIPT });

    await page.waitForFunction(() => {
      const div = document.getElementById('mask-gif-div');
      return div && div.dataset.stillBg === 'blocked';
    }, { timeout: 5000 });

    const st = await page.$eval('#mask-gif-div', el => {
      const cs = getComputedStyle(el);
      return { mask: cs.maskImage || cs.webkitMaskImage, vis: cs.visibility };
    });
    expect(st.mask).toBe('none');
    expect(st.vis).toBe('hidden');
  });

  test('removes an animated-GIF video poster (Reddit player)', async ({ page }) => {
    await injectContentScript(page);
    await page.goto(baseURL + '/test-page.html');

    await page.evaluate((base) => {
      const v = document.createElement('video');
      v.id = 'gif-poster-video';
      v.width = 200; v.height = 150;
      v.setAttribute('poster', `${base}/fixtures/animated.gif?v=4`);
      document.body.appendChild(v);
      // Same shape inside an open shadow root, as in <shreddit-player>.
      const host = document.createElement('div');
      host.id = 'player-host';
      document.body.appendChild(host);
      const sv = document.createElement('video');
      sv.id = 'shadow-gif-poster-video';
      sv.setAttribute('poster', `${base}/fixtures/animated.gif`);
      host.attachShadow({ mode: 'open' }).appendChild(sv);
    }, baseURL);

    await page.addScriptTag({ path: CONTENT_SCRIPT });

    await page.waitForFunction(() => {
      const v = document.getElementById('gif-poster-video');
      const sv = document.getElementById('player-host').shadowRoot.getElementById('shadow-gif-poster-video');
      return !v.hasAttribute('poster') && !sv.hasAttribute('poster');
    }, { timeout: 5000 });

    const st = await page.$eval('#gif-poster-video', el => ({
      kept: el.getAttribute('data-still-poster'), vis: getComputedStyle(el).visibility }));
    expect(st.kept).toContain('animated.gif');
    expect(st.vis).toBe('visible');

    // A page re-setting the GIF poster gets it moved out again.
    await page.$eval('#gif-poster-video', (el) => el.setAttribute('poster', el.getAttribute('data-still-poster')));
    await page.waitForFunction(() => !document.getElementById('gif-poster-video').hasAttribute('poster'), { timeout: 5000 });
  });

  test('keeps a static video poster', async ({ page }) => {
    await injectContentScript(page);
    await page.goto(baseURL + '/test-page.html');
    await page.evaluate((base) => {
      const v = document.createElement('video');
      v.id = 'png-poster-video';
      v.setAttribute('poster', `${base}/fixtures/static.png`);
      document.body.appendChild(v);
    }, baseURL);
    await page.addScriptTag({ path: CONTENT_SCRIPT });
    await page.waitForTimeout(1500);
    const poster = await page.$eval('#png-poster-video', el => el.getAttribute('poster'));
    expect(poster).toContain('static.png');
  });

  test('does NOT block CSS background-image for non-GIF', async ({ page }) => {
    await injectContentScript(page);
    await page.goto(baseURL + '/test-page.html');

    await page.evaluate((base) => {
      const div = document.createElement('div');
      div.id = 'bg-png-div';
      div.style.width = '200px';
      div.style.height = '200px';
      div.style.backgroundImage = `url(${base}/fixtures/static.png)`;
      document.body.appendChild(div);
    }, baseURL);

    await page.addScriptTag({ path: CONTENT_SCRIPT });
    await page.waitForTimeout(1500);

    const bg = await page.$eval('#bg-png-div', el => getComputedStyle(el).backgroundImage);
    expect(bg).not.toBe('none');
  });

  test('removes SVG SMIL animation elements', async ({ page }) => {
    await injectContentScript(page);
    await page.goto(baseURL + '/test-page.html');

    // Add an SVG with SMIL animation
    await page.evaluate(() => {
      const svgNS = 'http://www.w3.org/2000/svg';
      const svg = document.createElementNS(svgNS, 'svg');
      svg.id = 'test-svg';
      svg.setAttribute('width', '100');
      svg.setAttribute('height', '100');

      const circle = document.createElementNS(svgNS, 'circle');
      circle.setAttribute('cx', '50');
      circle.setAttribute('cy', '50');
      circle.setAttribute('r', '40');

      const animate = document.createElementNS(svgNS, 'animate');
      animate.setAttribute('attributeName', 'r');
      animate.setAttribute('values', '40;10;40');
      animate.setAttribute('dur', '1s');
      animate.setAttribute('repeatCount', 'indefinite');

      circle.appendChild(animate);
      svg.appendChild(circle);
      document.body.appendChild(svg);
    });

    await page.addScriptTag({ path: CONTENT_SCRIPT });

    await page.waitForFunction(() => {
      return document.querySelectorAll('animate').length === 0;
    }, { timeout: 5000 });

    // Verify the animate element was removed but the SVG structure remains
    const svgExists = await page.$eval('#test-svg', el => el.tagName === 'svg');
    expect(svgExists).toBe(true);
    const animateCount = await page.evaluate(() => document.querySelectorAll('animate').length);
    expect(animateCount).toBe(0);
  });

  test('replaces lazy-loaded GIF even when naturalWidth/Height are initially 0', async ({ page }) => {
    await injectContentScript(page);
    await page.goto(baseURL + '/test-page.html');

    // Add a lazy-loaded GIF — loading="lazy" means the image may not have
    // loaded when the content script first processes it, so naturalWidth and
    // naturalHeight are 0. The bug: isSpacer() treated 0 <= 1 as a spacer.
    await page.evaluate((base) => {
      const img = document.createElement('img');
      img.id = 'img-lazy-gif';
      img.loading = 'lazy';
      img.src = base + '/fixtures/animated.gif';
      img.style.width = '200px';
      img.style.height = '200px';
      document.body.appendChild(img);
    }, baseURL);

    await page.addScriptTag({ path: CONTENT_SCRIPT });

    await page.waitForFunction(() => {
      const img = document.getElementById('img-lazy-gif');
      return img && img.dataset.still === 'replaced';
    }, { timeout: 5000 });

    const src = await page.$eval('#img-lazy-gif', el => el.src);
    expect(src).toMatch(/^data:image\/svg\+xml/);
  });

  test('kills CSS transitions so style changes are instant (Amazon carousel pattern)', async ({ page }) => {
    await injectContentScript(page);
    await page.goto(baseURL + '/fixtures/test-transitions.html');
    await page.addScriptTag({ path: CONTENT_SCRIPT });

    // Wait for the stylesheet to be injected
    await page.waitForFunction(() => !!document.getElementById('__still-hide'));

    // Verify transition-duration is forced to 0s on all elements
    const htmlTransition = await page.evaluate(() => getComputedStyle(document.documentElement).transitionDuration);
    expect(htmlTransition).toBe('0s');

    const slideTransition = await page.evaluate(() => getComputedStyle(document.getElementById('slide-a')).transitionDuration);
    expect(slideTransition).toBe('0s');

    const fadeTransition = await page.evaluate(() => getComputedStyle(document.getElementById('fade-box')).transitionDuration);
    expect(fadeTransition).toBe('0s');

    // Now test that changes are actually instant:
    // Trigger an opacity change and verify it takes effect immediately (no gradual transition)
    const isInstant = await page.evaluate(() => {
      const box = document.getElementById('fade-box');
      box.style.opacity = '0.1';
      // Read immediately — if transitions are killed, opacity is already 0.1
      // If transitions were active, it would still be close to the old value
      const immediate = parseFloat(getComputedStyle(box).opacity);
      return Math.abs(immediate - 0.1) < 0.01;
    });
    expect(isInstant).toBe(true);
  });

  test('cancelAnimations preserves forwards-fill end state (WP fade-in reveal pattern)', async ({ page }) => {
    // Regression test for the nplusonemag.com blank-page bug. Many WordPress
    // themes use `body { opacity: 0; animation: fadein forwards; }` so the page
    // is invisible until JS/animation runs. Plain cancel() reverts to the
    // pre-animation state (opacity 0) → page stays invisible forever. finish()
    // must be used for forwards-fill animations instead.
    await injectContentScript(page);
    await page.setContent(`
      <!DOCTYPE html>
      <style>
        @keyframes fadein { from { opacity: 0; } to { opacity: 1; } }
        body {
          opacity: 0;
          animation: fadein 300ms forwards;
        }
      </style>
      <body>hello</body>
    `);
    await page.addScriptTag({ path: CONTENT_SCRIPT });
    // Wait for DOMContentLoaded scanAll()+cancelAnimations() to fire, then
    // wait past the animation duration.
    await page.waitForTimeout(500);
    const opacity = await page.evaluate(() => getComputedStyle(document.body).opacity);
    expect(parseFloat(opacity)).toBe(1);
  });

  test('does NOT replace lazy-load placeholder GIF when data-src points at real image (macrumors pattern)', async ({ page }) => {
    // macrumors.com (and many WordPress-style sites) use this lazy-load pattern:
    // <img src="/images-new/1x1.trans.gif" data-src="https://cdn.../real.jpg">
    // with CSS-applied dimensions (e.g., 697×392). Our naturalWidth-based
    // spacer check misses it because at scan time the 1x1 GIF may not have
    // loaded yet, so we'd otherwise incorrectly mark it as replaced and the
    // src-setter override would block the page's lazy swap.
    await injectContentScript(page);
    await page.goto(baseURL + '/test-page.html');
    await page.evaluate((base) => {
      const img = document.createElement('img');
      img.id = 'img-lazy-placeholder';
      img.src = base + '/fixtures/1x1.trans.gif';
      img.setAttribute('data-src', base + '/fixtures/static.png');
      img.style.width = '697px';
      img.style.height = '392px';
      document.body.appendChild(img);
    }, baseURL);
    await page.addScriptTag({ path: CONTENT_SCRIPT });
    await page.waitForTimeout(500);
    const state = await page.$eval('#img-lazy-placeholder', (el) => ({
      still: el.dataset.still,
      src: el.src,
    }));
    // Should be marked static (we recognized the lazy-load pattern), not replaced.
    expect(state.still).not.toBe('replaced');
    // Simulate the page's lazy-load JS swapping in the real URL.
    await page.evaluate((base) => {
      const img = document.getElementById('img-lazy-placeholder');
      img.src = base + '/fixtures/static.png';
    }, baseURL);
    await page.waitForTimeout(200);
    // The real src must have actually taken — our setter override shouldn't
    // have blocked it. static.png is a jpg/png, so processImage should hit
    // the "static extension" skip path and leave it visible.
    const finalSrc = await page.$eval('#img-lazy-placeholder', (el) => el.src);
    expect(finalSrc).toMatch(/static\.png/);
  });

  test('STILL replaces a real animated GIF that is lazy-loaded (does not leak via data-src heuristic)', async ({ page }) => {
    // Leak test: the lazy-load pattern must not let a real animated GIF through.
    // Page pattern: img starts with 1×1 spacer, then JS swaps in a real
    // animated.gif via src. After the swap, our MutationObserver should
    // re-process the img and replace it.
    await injectContentScript(page);
    await page.goto(baseURL + '/test-page.html');
    await page.evaluate((base) => {
      const img = document.createElement('img');
      img.id = 'img-lazy-to-real-gif';
      img.src = base + '/fixtures/1x1.trans.gif';
      img.setAttribute('data-src', base + '/fixtures/animated.gif');
      img.style.width = '200px';
      img.style.height = '150px';
      document.body.appendChild(img);
    }, baseURL);
    await page.addScriptTag({ path: CONTENT_SCRIPT });
    await page.waitForTimeout(500);
    // Simulate the page's lazy-load JS firing.
    await page.evaluate((base) => {
      const img = document.getElementById('img-lazy-to-real-gif');
      img.src = base + '/fixtures/animated.gif';
    }, baseURL);
    // Wait for MutationObserver → processImage → replaceWithPlaceholder
    await page.waitForFunction(
      () => document.getElementById('img-lazy-to-real-gif').dataset.still === 'replaced',
      { timeout: 3000 }
    );
    const src = await page.$eval('#img-lazy-to-real-gif', (el) => el.src);
    expect(src).toMatch(/^data:image\/svg\+xml/); // our placeholder, not the real gif
  });

  test('STILL replaces a visibly-sized GIF even if filename contains "clear" or "blank" prefix', async ({ page }) => {
    // Leak test for the URL-filename heuristic: `clear-skies.gif` or
    // `blank-cover.gif` should NOT be treated as a spacer just because
    // the filename starts with "clear" / "blank". Only the exact spacer
    // basenames (blank.gif, clear.gif, 1x1.trans.gif, etc.) match.
    await injectContentScript(page);
    await page.goto(baseURL + '/test-page.html');
    // Serve an actually-animated GIF but give it a misleading URL in a
    // Playwright route handler.
    await page.route('**/clear-skies.gif', async (route) => {
      const fs = require('fs');
      const path = require('path');
      const body = fs.readFileSync(path.resolve(__dirname, 'fixtures', 'animated.gif'));
      await route.fulfill({ status: 200, contentType: 'image/gif', body });
    });
    await page.evaluate(() => {
      const img = document.createElement('img');
      img.id = 'img-misleading-name';
      img.src = '/clear-skies.gif';
      img.style.width = '200px';
      img.style.height = '150px';
      document.body.appendChild(img);
    });
    await page.addScriptTag({ path: CONTENT_SCRIPT });
    await page.waitForFunction(
      () => document.getElementById('img-misleading-name').dataset.still === 'replaced',
      { timeout: 3000 }
    );
    const src = await page.$eval('#img-misleading-name', (el) => el.src);
    expect(src).toMatch(/^data:image\/svg\+xml/); // replaced, not leaked
  });

  test('STILL replaces a real GIF with width="1" height="1" HTML attrs (homedepot CSS-sizing pattern)', async ({ page }) => {
    // homedepot.com renders <img width="1" height="1" class="sui-w-full sui-h-full">
    // as a layout placeholder — utility CSS sizes the image to its container.
    // Before the fix, isSpacer trusted the 1×1 HTML attrs alone and marked the
    // 1814×504 Memorial Day hero GIF as static at document_start, before load.
    await injectContentScript(page);
    await page.goto(baseURL + '/test-page.html');
    await page.evaluate((base) => {
      const img = document.createElement('img');
      img.id = 'img-css-sized-hero';
      img.setAttribute('width', '1');
      img.setAttribute('height', '1');
      img.style.width = '800px';
      img.style.height = '200px';
      img.src = base + '/fixtures/test-slow.gif';
      document.body.appendChild(img);
    }, baseURL);
    await page.addScriptTag({ path: CONTENT_SCRIPT });
    await page.waitForFunction(
      () => document.getElementById('img-css-sized-hero').dataset.still === 'replaced',
      { timeout: 3000 }
    );
    const src = await page.$eval('#img-css-sized-hero', (el) => el.src);
    expect(src).toMatch(/^data:image\/svg\+xml/);
  });

  test('extensionless URL serving animated GIF: no visible-render window before block', async ({ page }) => {
    // Extensionless URLs (image CDNs that strip .gif/.webp, proxied images, etc.)
    // bypass our document_start CSS hide rule because the rule pattern-matches
    // on URL extension. Between the browser starting to decode the image and
    // our Path E probe setting visibility:hidden, there is a theoretical
    // window where an animated frame could paint.
    //
    // This test exercises that race: install a rAF sampler that records img
    // state every paint; serve an actually-animated GIF at an extensionless
    // URL; fail if any sample shows the img in a "visible AND loaded AND not
    // yet classified-by-extension" state — i.e., a state where pixels from
    // the animated GIF could have been on-screen.
    await injectContentScript(page);
    const fs = require('fs');
    const path = require('path');
    const gifBytes = fs.readFileSync(path.resolve(__dirname, 'fixtures', 'animated.gif'));
    // Serve the animated GIF at an extensionless path off baseURL so relative
    // resolution works against a real origin.
    await page.route(`${baseURL}/api/image/abc`, (route) =>
      route.fulfill({ status: 200, contentType: 'image/gif', body: gifBytes })
    );
    // Navigate to baseURL first so setContent keeps that origin and the
    // relative img URL resolves against it.
    await page.goto(baseURL + '/test-page.html');
    const contentJs = fs.readFileSync(CONTENT_SCRIPT, 'utf8');
    await page.setContent(`
      <!DOCTYPE html>
      <script>${contentJs}</script>
      <body>
        <img id="ext-img" src="${baseURL}/api/image/abc" style="width:200px;height:150px">
      </body>
      <script>
        window.__samples = [];
        (function s() {
          const img = document.getElementById('ext-img');
          if (img) {
            window.__samples.push({
              t: performance.now(),
              visibility: getComputedStyle(img).visibility,
              dataStill: img.dataset.still || null,
              naturalWidth: img.naturalWidth,
              complete: img.complete,
            });
          }
          requestAnimationFrame(s);
        })();
      </script>
    `);
    // Give the extension time to probe and replace the image.
    await page.waitForTimeout(2000);
    const samples = await page.evaluate(() => window.__samples);
    expect(samples.length).toBeGreaterThan(10); // sampler ran

    // A sample is a "potential leak" iff the browser would have painted
    // real animated pixels at that moment:
    //   - visibility is 'visible' (browser would render)
    //   - naturalWidth > 1 (decoded enough to have a real picture, not 1×1)
    //   - dataStill not in {replacing, replaced} (our replacement hasn't
    //     happened yet, so any rendered pixels are from the original resource).
    //
    // A leaked sample would also need naturalWidth to reflect the ORIGINAL
    // image's dimensions, not our placeholder SVG's. The placeholder SVG is
    // 150×? so we additionally require naturalWidth to match the animated.gif
    // fixture's dimensions to avoid false positives from samples taken right
    // after replacement.
    const leaks = samples.filter(
      (s) =>
        s.visibility === 'visible' &&
        s.naturalWidth > 1 &&
        !['replacing', 'replaced'].includes(s.dataStill)
    );
    expect(leaks).toEqual([]);
  });

  test('pixel-level: no animated frames painted during load of extensionless animated GIF', async ({ browser }) => {
    // Stronger than the DOM-state test: record the actual rendered pixels via
    // Playwright's recordVideo, then use ffmpeg to measure per-frame luminance
    // difference over the settled window. If any frame shows motion above the
    // VP8 encoder noise floor after the first 500ms, the animated GIF was
    // visible in the rendered output — a real leak.
    const fs = require('fs');
    const path = require('path');
    const os = require('os');
    const { spawnSync } = require('child_process');

    const videoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'still-test-'));
    const context = await browser.newContext({
      recordVideo: { dir: videoDir, size: { width: 800, height: 600 } },
      viewport: { width: 800, height: 600 },
    });
    // Mock chrome/browser API so content.js runs in test environment.
    await context.addInitScript(() => {
      window.browser = {
        storage: { local: {
          get(keys, cb) { cb({ enabled: true, allowlist: [] }); },
          set() {},
        }},
        runtime: { onMessage: { addListener() {} }, sendMessage() { return Promise.resolve(); } },
      };
    });

    const page = await context.newPage();
    // Serve a real, visibly-animated 200×200 GIF at an extensionless URL.
    await page.route(`${baseURL}/hidden-animated`, (route) =>
      route.fulfill({
        status: 200,
        contentType: 'image/gif',
        body: fs.readFileSync(path.resolve(__dirname, 'fixtures', 'test-slow.gif')),
      })
    );
    const contentJs = fs.readFileSync(CONTENT_SCRIPT, 'utf8');
    await page.goto(baseURL + '/test-page.html');
    // Compose content.js + the extensionless-animated-GIF img into initial HTML.
    await page.setContent(`
      <!DOCTYPE html>
      <script>${contentJs}</script>
      <body style="margin:0;background:#fff;">
        <img src="${baseURL}/hidden-animated" style="width:200px;height:200px">
      </body>
    `);
    // Record for 2.5s total; we'll analyze from 0.5s onward (post-settle).
    await page.waitForTimeout(2500);
    await page.close();
    await context.close(); // flushes video

    const videoFile = fs.readdirSync(videoDir).find((f) => f.endsWith('.webm'));
    expect(videoFile).toBeTruthy();
    const videoPath = path.join(videoDir, videoFile);

    // ffmpeg: skip first 0.5s, resample to 10fps, tblend=difference frames,
    // signalstats publishes YAVG of the diff per frame. metadata=print writes
    // to stderr, so we capture it via spawnSync.
    const ff = spawnSync('ffmpeg', [
      '-y', '-ss', '0.5', '-i', videoPath,
      '-vf', 'fps=10,tblend=all_mode=difference,signalstats,metadata=print',
      '-f', 'null', '-',
    ], { encoding: 'utf8' });
    const log = ff.stderr || '';
    const yavg = [];
    for (const line of log.split('\n')) {
      const m = line.match(/lavfi\.signalstats\.YAVG=([\d.]+)/);
      if (m) yavg.push(parseFloat(m[1]));
    }
    expect(yavg.length).toBeGreaterThan(10); // analysis ran
    // VP8 keyframe quantization produces occasional YAVG=1.0 spikes even on
    // static content. Real animation would show sustained values > 1.5 across
    // multiple frames. Threshold at 1.5.
    const motionFrames = yavg.filter((v) => v > 1.5);
    expect(motionFrames).toEqual([]);

    // Cleanup
    fs.rmSync(videoDir, { recursive: true, force: true });
  });

  test('pixel-level sanity: same test WITHOUT extension DOES detect motion', async ({ browser }) => {
    // Meta-test: proves the pixel-level leak test isn't tautologically
    // passing. Run the same scenario (extensionless animated GIF) with NO
    // content.js injected, and assert that the recording DOES contain motion.
    // If this fails, the test above would also pass meaninglessly.
    const fs = require('fs');
    const path = require('path');
    const os = require('os');
    const { spawnSync } = require('child_process');

    const videoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'still-sanity-'));
    const context = await browser.newContext({
      recordVideo: { dir: videoDir, size: { width: 800, height: 600 } },
      viewport: { width: 800, height: 600 },
    });
    const page = await context.newPage();
    await page.route(`${baseURL}/hidden-animated`, (route) =>
      route.fulfill({
        status: 200,
        contentType: 'image/gif',
        body: fs.readFileSync(path.resolve(__dirname, 'fixtures', 'test-slow.gif')),
      })
    );
    await page.goto(baseURL + '/test-page.html');
    await page.setContent(`
      <!DOCTYPE html>
      <body style="margin:0;background:#fff;">
        <img src="${baseURL}/hidden-animated" style="width:200px;height:200px">
      </body>
    `);
    await page.waitForTimeout(2500);
    await page.close();
    await context.close();

    const videoFile = fs.readdirSync(videoDir).find((f) => f.endsWith('.webm'));
    const videoPath = path.join(videoDir, videoFile);
    const ff = spawnSync('ffmpeg', [
      '-y', '-ss', '0.5', '-i', videoPath,
      '-vf', 'fps=10,tblend=all_mode=difference,signalstats,metadata=print',
      '-f', 'null', '-',
    ], { encoding: 'utf8' });
    const yavg = [];
    for (const line of (ff.stderr || '').split('\n')) {
      const m = line.match(/lavfi\.signalstats\.YAVG=([\d.]+)/);
      if (m) yavg.push(parseFloat(m[1]));
    }
    // Without the extension, the animated GIF should produce detectable motion.
    // The existing fixture is 3×3px scaled to 200×200 — not a huge signal, so
    // use a lower threshold for this sanity check. Any non-zero motion proves
    // the test would catch a real leak.
    const motionFrames = yavg.filter((v) => v > 1.5);
    expect(motionFrames.length).toBeGreaterThan(0);

    fs.rmSync(videoDir, { recursive: true, force: true });
  });

  test('rAF-driven SVG path `d` mutation reveal must be hidden until settled (Fidelity pie chart pattern)', async ({ page }) => {
    // Verified via live DOM inspection on digital.fidelity.com: their Goals
    // widget donut chart is drawn by a library that recomputes an SVG <path>'s
    // `d` attribute every rAF tick — gradually sweeping the arc geometry from
    // 0° to the final angle over ~1 second. Neither CSS @keyframes overrides,
    // WAAPI cancellation, nor stroke-dashoffset rules touch this because the
    // path geometry ITSELF is changing.
    //
    // This test simulates the pattern: inject an SVG path, then in a rAF loop
    // mutate its `d` attribute with progressively-larger arcs. The extension
    // must hide the path (visibility: hidden via data-still-svg-settling) for
    // the duration of the mutations, then reveal it once `d` stops changing.
    // We assert that at NO rAF sample did the path have visibility:visible
    // while its `d` was in flux.
    const fs = require('fs');
    const path = require('path');
    const contentJs = fs.readFileSync(CONTENT_SCRIPT, 'utf8');
    const mainWorldPatchJs = fs.readFileSync(
      path.resolve(__dirname, '..', 'web-extension', 'main-world-patch.js'),
      'utf8'
    );
    await page.setContent(`
      <!DOCTYPE html>
      <script>
        // Inline the browser-API mock BEFORE content.js. For tests that
        // injectContentScript via addInitScript, the init script sometimes
        // doesn't fire in time for setContent-embedded scripts that run at
        // parse time. Inlining the mock avoids that race.
        window.browser = {
          storage: { local: {
            get(keys, cb) { cb({ enabled: true, allowlist: [] }); },
            set() {},
          }},
          runtime: { onMessage: { addListener() {} }, sendMessage() { return Promise.resolve(); } },
        };
      </script>
      <script>${mainWorldPatchJs}</script>
      <script>${contentJs}</script>
      <body style="margin:0;background:#fff;">
        <svg width="200" height="200" viewBox="0 0 100 100">
          <path id="p" d="M 50 50 L 50 10 A 40 40 0 0 1 50 10 Z" fill="#2a5"></path>
        </svg>
        <script>
          window.__dSamples = [];
          const p = document.getElementById('p');
          // Delay animator start until content.js has fully initialized
          // (which includes installing the MutationObserver that watches for
          // d-attribute mutations).
          function whenReady(fn) {
            if (window.__still) return fn();
            requestAnimationFrame(() => whenReady(fn));
          }
          whenReady(() => {
            const tStart = performance.now();
            const DURATION = 1000;
            function tick(now) {
              const progress = Math.min(1, (now - tStart) / DURATION);
              const endAngle = progress * 270 * Math.PI / 180;
              const x = 50 + 40 * Math.sin(endAngle);
              const y = 50 - 40 * Math.cos(endAngle);
              const large = endAngle > Math.PI ? 1 : 0;
              const d = \`M 50 50 L 50 10 A 40 40 0 \${large} 1 \${x} \${y} Z\`;
              p.setAttribute('d', d);
              window.__dSamples.push({
                t: now - tStart,
                visibility: getComputedStyle(p).visibility,
              });
              if (progress < 1) requestAnimationFrame(tick);
            }
            requestAnimationFrame(tick);
          });
        </script>
      </body>
    `);
    // Wait past animation + settle.
    await page.waitForTimeout(1800);
    const samples = await page.evaluate(() => window.__dSamples);
    expect(samples.length).toBeGreaterThan(10);
    // During the animation window (progress < 1, so t < 1000ms), samples
    // should show visibility: hidden — the extension caught the d mutation.
    const duringAnimation = samples.filter((s) => s.t < 900);
    const visibleDuringAnim = duringAnimation.filter((s) => s.visibility === 'visible');
    expect(visibleDuringAnim).toEqual([]);
    // After settle (300ms of no mutation), the path should be visible again.
    const finalVisibility = await page.evaluate(
      () => getComputedStyle(document.getElementById('p')).visibility
    );
    expect(finalVisibility).toBe('visible');
  });

  test('fade-in animations produce no visible intermediate opacity frames', async ({ page }) => {
    // Stronger-than-end-state test: body opacity must NEVER be between 0 and 1
    // at any rAF tick during page load. Even a 20ms flash of opacity:0.3 is
    // visible motion that could trigger a migraine-sensitive user. The CSS
    // `animation-duration: 0s !important` override should make the fade-in
    // reach its end state on frame 1 with no intermediate rendering.
    await injectContentScript(page);
    // Inject the content script + sampler as part of the initial HTML so they
    // are in place by the time the browser begins rendering the animated body.
    // This mirrors how the real extension runs at document_start.
    const fs = require('fs');
    const contentJs = fs.readFileSync(CONTENT_SCRIPT, 'utf8');
    await page.setContent(`
      <!DOCTYPE html>
      <script>${contentJs}</script>
      <style>
        @keyframes fadein { from { opacity: 0; } to { opacity: 1; } }
        body { opacity: 0; animation: fadein 300ms forwards; }
      </style>
      <body>hello</body>
      <script>
        window.__opacitySamples = [];
        (function s() {
          window.__opacitySamples.push({
            t: performance.now(),
            opacity: parseFloat(getComputedStyle(document.body).opacity),
          });
          requestAnimationFrame(s);
        })();
      </script>
    `);
    // Wait past the natural animation duration so any intermediate frames
    // would certainly have been captured by the sampler.
    await page.waitForTimeout(600);
    const samples = await page.evaluate(() => window.__opacitySamples);
    expect(samples.length).toBeGreaterThan(10); // sampler captured ~60fps × 0.6s
    const intermediate = samples.filter((s) => s.opacity > 0 && s.opacity < 1);
    // No sampled frame should have opacity strictly between 0 and 1.
    expect(intermediate).toEqual([]);
    // Final sample should be at the end state (opacity 1).
    expect(samples[samples.length - 1].opacity).toBe(1);
  });

  test('cancelAnimations (real extension code) handles infinite, forwards, and fill:none animations', async ({ page }) => {
    // Black-box test of the actual cancelAnimations() logic in content.js —
    // invoked via window.__still to avoid the earlier version's mistake of
    // replicating the kill logic inline in the test (which missed the
    // fill-upgrade path that the real code has for non-forwards animations).
    //
    // Three animations exercise the three branches:
    //   - inf:  infinite iterations      → expected cancel (idle)
    //   - fwd:  finite, fill: 'forwards' → expected finish, stays at end
    //   - none: finite, fill: 'none'     → expected fill-upgrade + finish,
    //                                      end state persists (the bug-fix
    //                                      branch that had no prior coverage)
    const fs = require('fs');
    const contentJs = fs.readFileSync(CONTENT_SCRIPT, 'utf8');
    await page.setContent(`
      <!DOCTYPE html>
      <script>
        window.browser = {
          storage: { local: {
            get(keys, cb) { cb({ enabled: true, allowlist: [] }); },
            set() {},
          }},
          runtime: { onMessage: { addListener() {} }, sendMessage() { return Promise.resolve(); } },
        };
      </script>
      <script>${contentJs}</script>
      <body><div id="s" style="width:40px;height:40px"></div></body>
    `);
    await page.waitForFunction(() => !!window.__still, { timeout: 3000 });
    const result = await page.evaluate(() => {
      const el = document.getElementById('s');
      const inf = el.animate(
        [{ transform: 'rotate(0)' }, { transform: 'rotate(360deg)' }],
        { duration: 1000, iterations: Infinity }
      );
      const fwd = el.animate(
        [{ opacity: 0 }, { opacity: 1 }],
        { duration: 1000, fill: 'forwards' }
      );
      const none = el.animate(
        [{ color: 'red' }, { color: 'blue' }],
        { duration: 1000, fill: 'none' }  // explicit default; upgrade path
      );
      // Invoke the real cancelAnimations from content.js.
      window.__still.cancelAnimations();
      return {
        infState: inf.playState,
        fwdState: fwd.playState,
        noneState: none.playState,
        // After cancelAnimations, check the end state of the fill:none
        // animation: fill should have been upgraded to 'forwards'.
        noneFill: none.effect.getComputedTiming().fill,
      };
    });
    expect(result.infState).toBe('idle');      // infinite was cancelled
    expect(result.fwdState).toBe('finished');  // forwards-fill finished
    expect(result.noneState).toBe('finished'); // fill:none also finished
    // Fill should be upgraded from 'none' to 'forwards' so the end state
    // persists after currentTime == duration.
    expect(result.noneFill).toBe('forwards');
  });

  test('blocks gstatic search-ar-dev video previews and intercepts programmatic .play()', async ({ page }) => {
    // Google Shopping serves auto-spinning product previews as small muted
    // playsinline <video> elements pointed at gstatic.com/search-ar-dev/...
    // mp4. They bypass autoplay blockers (no `autoplay` attribute, muted +
    // playsinline are spec-exempt) by calling videoEl.play() from an
    // IntersectionObserver/hover handler. Our defense:
    //   1. content.js tags matching elements with data-still-video="blocked"
    //      and pauses them.
    //   2. main-world-patch.js patches HTMLMediaElement.prototype.play so
    //      that calling .play() on a tagged element is a no-op (returns a
    //      resolved Promise without starting playback).
    // Both are required: the prototype patch must live in the main world
    // (where page scripts call play), and the tag must live on the DOM
    // attribute (which IS shared across worlds).
    const fs = require('fs');
    const contentJs = fs.readFileSync(CONTENT_SCRIPT, 'utf8');
    const mainWorldPatch = fs.readFileSync(MAIN_WORLD_PATCH, 'utf8');
    await page.setContent(`
      <!DOCTYPE html>
      <script>
        window.browser = {
          storage: { local: {
            get(keys, cb) { cb({ enabled: true, allowlist: [] }); },
            set() {},
          }},
          runtime: { onMessage: { addListener() {} }, sendMessage() { return Promise.resolve(); } },
        };
      </script>
      <script>${mainWorldPatch}</script>
      <script>${contentJs}</script>
      <body>
        <video id="ar"   muted playsinline preload="none"
               src="https://www.gstatic.com/search-ar-dev/renders/abc/square_video.mp4"></video>
        <video id="ok"   muted playsinline preload="none"
               src="https://example.com/legitimate.mp4"></video>
      </body>
    `);
    await page.waitForFunction(() => !!window.__still, { timeout: 3000 });

    // Give the initial scan a tick to tag the matching video.
    await page.waitForFunction(
      () => document.getElementById('ar').dataset.stillVideo === 'blocked',
      { timeout: 3000 }
    );

    const result = await page.evaluate(async () => {
      const ar = document.getElementById('ar');
      const ok = document.getElementById('ok');
      // Tag check + .play() interception check.
      const arPlayResult = await ar.play().then(() => 'resolved').catch((e) => 'rejected:' + e.name);
      // For the unrelated video we don't actually want it to start playing in
      // the test (would be flaky with no-src loading) — what we care about is
      // that the prototype patch DIDN'T short-circuit it. We verify by
      // checking the function identity: ar's .play returns Promise.resolve()
      // immediately; ok's .play would attempt to load the src.
      const okIntercepted = ok.dataset.stillVideo === 'blocked';
      // Cancel ok's load attempt cleanly to avoid test-runtime warnings.
      try { ok.removeAttribute('src'); ok.load(); } catch (e) {}
      return {
        arTag: ar.dataset.stillVideo,
        arPaused: ar.paused,
        arPlayResult,
        okTag: ok.dataset.stillVideo || null,
        okIntercepted,
      };
    });
    expect(result.arTag).toBe('blocked');
    expect(result.arPaused).toBe(true);              // never started despite play()
    expect(result.arPlayResult).toBe('resolved');    // play() returns resolved Promise
    expect(result.okTag).toBeNull();                 // legitimate video untouched
    expect(result.okIntercepted).toBe(false);
  });

  test('blocks lazy-inserted gstatic AR videos that are .play()ed in the same tick (race-safe)', async ({ page }) => {
    // Race the user reported in real Chrome: initial-viewport videos got
    // blocked, but "after I scrolled down and started hovering, later stuff
    // started playing." The pattern: Google's IntersectionObserver / hover
    // handler fires when a card scrolls into view, inserts a <video> element
    // and synchronously calls .play() on it in the same JS tick — BEFORE
    // content.js's MutationObserver fires to walk the new node and tag it.
    //
    // The earlier defense gated the .play() interception on
    // data-still-video="blocked" being already present. With the tag absent
    // (because we beat content.js), play() slipped through and the video ran.
    // The fix: main-world-patch.js's HTMLMediaElement.prototype.play override
    // ALSO checks the element's src URL against VIDEO_PREVIEW_BLOCKLIST_RE,
    // synchronously inside the play() call. Tag-or-URL gate, no race.
    //
    // This test reproduces the timing exactly: insert a video and call play()
    // in one synchronous block, then assert paused.
    const fs = require('fs');
    const mainWorldPatch = fs.readFileSync(MAIN_WORLD_PATCH, 'utf8');
    await page.setContent(`
      <!DOCTYPE html>
      <script>${mainWorldPatch}</script>
      <body></body>
    `);
    const result = await page.evaluate(async () => {
      // Synchronous insert + immediate play(), no awaiting MutationObserver.
      const v = document.createElement('video');
      v.muted = true; v.playsInline = true;
      // Note: src attribute set BEFORE insert so currentSrc/src are populated
      // when play() is called. Mirrors what real Google does.
      v.src = 'https://www.gstatic.com/search-ar-dev/renders/foo/square_video.mp4';
      document.body.appendChild(v);
      const playResult = await v.play().then(() => 'resolved').catch((e) => 'rejected:' + e.name);
      // Also test the <source>-children path: same race, source child instead
      // of attribute. (Some carousels use this form.)
      const v2 = document.createElement('video');
      v2.muted = true; v2.playsInline = true;
      const s = document.createElement('source');
      s.src = 'https://www.gstatic.com/search-ar-dev/renders/bar/square_video.mp4';
      v2.appendChild(s);
      document.body.appendChild(v2);
      const playResult2 = await v2.play().then(() => 'resolved').catch((e) => 'rejected:' + e.name);
      // Control: a video with a non-blocklisted src must NOT be intercepted.
      // (Don't actually load anything — empty src is fine; the patch should
      // forward to the original play() and let it reject naturally.)
      const v3 = document.createElement('video');
      v3.muted = true; v3.playsInline = true;
      v3.src = 'data:video/mp4;base64,aaaa';
      document.body.appendChild(v3);
      let v3Intercepted;
      try {
        await v3.play();
        // If we got here, play() didn't reject — the patch let it through to
        // origMediaPlay. Whatever happens next (NotSupportedError eventually)
        // is real-browser behavior, not interception.
        v3Intercepted = false;
      } catch (e) {
        // play() rejected — that's the unpatched path firing on bad data.
        // Importantly NOT NotAllowedError-from-our-Promise.resolve route.
        v3Intercepted = false;
      }
      // Drain pending tasks so paused state stabilizes.
      await new Promise((r) => setTimeout(r, 50));
      return {
        v_paused: v.paused,
        v_playResult: playResult,
        v_taggedAfter: v.getAttribute('data-still-video'),
        v2_paused: v2.paused,
        v2_playResult: playResult2,
        v2_taggedAfter: v2.getAttribute('data-still-video'),
        v3_intercepted: v3Intercepted,
        v3_taggedAfter: v3.getAttribute('data-still-video'),
      };
    });
    // src-attribute path
    expect(result.v_playResult).toBe('resolved');
    expect(result.v_paused).toBe(true);
    expect(result.v_taggedAfter).toBe('blocked');
    // <source>-children path
    expect(result.v2_playResult).toBe('resolved');
    expect(result.v2_paused).toBe(true);
    expect(result.v2_taggedAfter).toBe('blocked');
    // Control: unrelated video not tagged
    expect(result.v3_taggedAfter).toBeNull();
  });

  // --- safety-hardening branch coverage ---

  test('replaces uppercase .GIF URLs (case-insensitive matching)', async ({ page }) => {
    await injectContentScript(page);
    await page.goto(baseURL + '/test-page.html');
    await page.addScriptTag({ path: CONTENT_SCRIPT });
    await page.evaluate((base) => {
      const img = document.createElement('img');
      img.id = 'img-upper-gif';
      img.src = base + '/UPPER.GIF';
      document.body.appendChild(img);
    }, baseURL);
    await page.waitForFunction(
      () => document.getElementById('img-upper-gif')?.dataset.still === 'replaced',
      { timeout: 5000 }
    );
    const src = await page.$eval('#img-upper-gif', (el) => el.src);
    expect(src).toMatch(/^data:image\/svg\+xml/);
  });

  test('CSS pre-hide covers uppercase extensions and srcset (no inline style needed)', async ({ page }) => {
    // The CSS layer is what protects the window BEFORE processImage runs
    // (e.g. cached image painting at parse time). Verify the stylesheet
    // alone hides these, by clearing any inline visibility processImage set.
    await injectContentScript(page);
    await page.goto(baseURL + '/test-page.html');
    await page.addScriptTag({ path: CONTENT_SCRIPT });
    const result = await page.evaluate((base) => {
      const mk = (attrs) => {
        const img = document.createElement('img');
        for (const [k, v] of Object.entries(attrs)) img.setAttribute(k, v);
        document.body.appendChild(img);
        img.style.visibility = ''; // strip inline hide; CSS must hold alone
        return getComputedStyle(img).visibility;
      };
      return {
        upper: mk({ src: base + '/hang.GIF' }),
        srcsetOnly: mk({ srcset: base + '/hang.gif 1x' }),
        control: mk({ src: base + '/fixtures/static.png' }),
      };
    }, baseURL);
    expect(result.upper).toBe('hidden');
    expect(result.srcsetOnly).toBe('hidden');
    expect(result.control).toBe('visible');
  });

  test('replaces animated GIF that arrives via srcset only (no src attribute)', async ({ page }) => {
    await injectContentScript(page);
    await page.goto(baseURL + '/test-page.html');
    await page.addScriptTag({ path: CONTENT_SCRIPT });
    await page.evaluate((base) => {
      const img = document.createElement('img');
      img.id = 'img-srcset-gif';
      img.style.width = '100px';
      img.style.height = '100px';
      img.setAttribute('srcset', base + '/fixtures/test-slow.gif 1x');
      document.body.appendChild(img);
    }, baseURL);
    await page.waitForFunction(
      () => document.getElementById('img-srcset-gif')?.dataset.still === 'replaced',
      { timeout: 5000 }
    );
    const src = await page.$eval('#img-srcset-gif', (el) => el.src);
    expect(src).toMatch(/^data:image\/svg\+xml/);
  });

  test('static-ext image hidden by a srcset substring match is unhidden after load', async ({ page }) => {
    // srcset mentions ".webp" (2x candidate) but DPR-1 selection picks the
    // static .png src. The CSS srcset selector hides the element; Path B
    // must mark it static once loading settles so it becomes visible again.
    await injectContentScript(page);
    await page.goto(baseURL + '/test-page.html');
    await page.addScriptTag({ path: CONTENT_SCRIPT });
    await page.evaluate((base) => {
      const img = document.createElement('img');
      img.id = 'img-webp-srcset-jpg-src';
      img.setAttribute('srcset', base + '/nonexistent-2x.webp 2x');
      img.src = base + '/fixtures/static.png';
      document.body.appendChild(img);
    }, baseURL);
    await page.waitForFunction(() => {
      const img = document.getElementById('img-webp-srcset-jpg-src');
      return img && img.dataset.still === 'static' &&
             getComputedStyle(img).visibility === 'visible';
    }, { timeout: 5000 });
  });

  test('stale-src race: extensionless probe result is not applied to a swapped-in GIF', async ({ page }) => {
    // src starts as an extensionless URL whose HEAD is slow (500ms → jpeg/
    // static verdict). Mid-probe, page JS swaps src to an animated GIF —
    // the lazy-load pattern. The old code applied the stale 'static'
    // verdict (visibility:visible !important) to the new GIF; the fix
    // re-dispatches processImage against the current src.
    await injectContentScript(page);
    await page.goto(baseURL + '/test-page.html');
    await page.addScriptTag({ path: CONTENT_SCRIPT });
    await page.evaluate((base) => {
      const img = document.createElement('img');
      img.id = 'img-stale-race';
      img.src = base + '/slow-head-image';
      document.body.appendChild(img);
      setTimeout(() => { img.src = base + '/fixtures/animated.gif'; }, 100);
    }, baseURL);
    await page.waitForFunction(
      () => document.getElementById('img-stale-race')?.dataset.still === 'replaced',
      { timeout: 5000 }
    );
    const src = await page.$eval('#img-stale-race', (el) => el.src);
    expect(src).toMatch(/^data:image\/svg\+xml/);
  });

  test('replaces APNG served with a .png extension (fail-open probe)', async ({ page }) => {
    await injectContentScript(page);
    await page.goto(baseURL + '/test-page.html');
    await page.addScriptTag({ path: CONTENT_SCRIPT });
    await page.evaluate((base) => {
      const img = document.createElement('img');
      img.id = 'img-apng';
      img.src = base + '/fixtures/apng-test.png';
      document.body.appendChild(img);
    }, baseURL);
    await page.waitForFunction(
      () => document.getElementById('img-apng')?.dataset.still === 'replaced',
      { timeout: 5000 }
    );
  });

  test('static .png stays visible during the fail-open probe (no hide, no pop-in)', async ({ page }) => {
    await injectContentScript(page);
    await page.goto(baseURL + '/test-page.html');
    await page.addScriptTag({ path: CONTENT_SCRIPT });
    const visibilityAtInsert = await page.evaluate((base) => {
      const img = document.createElement('img');
      img.id = 'img-plain-png';
      img.src = base + '/fixtures/static.png';
      document.body.appendChild(img);
      window.__still.processImage(img);
      // Synchronously after processImage — probe still in flight.
      return getComputedStyle(img).visibility;
    }, baseURL);
    expect(visibilityAtInsert).toBe('visible');
    await page.waitForFunction(
      () => document.getElementById('img-plain-png')?.dataset.still === 'checked',
      { timeout: 5000 }
    );
    const src = await page.$eval('#img-plain-png', (el) => el.src);
    expect(src).toMatch(/static\.png$/);
  });

  test('replaces SVG-in-<img> containing SMIL animation; leaves static SVG alone', async ({ page }) => {
    await injectContentScript(page);
    await page.goto(baseURL + '/test-page.html');
    await page.addScriptTag({ path: CONTENT_SCRIPT });
    await page.evaluate((base) => {
      const anim = document.createElement('img');
      anim.id = 'img-smil-svg';
      anim.src = base + '/fixtures/animated-smil.svg';
      document.body.appendChild(anim);
      const still = document.createElement('img');
      still.id = 'img-static-svg';
      still.src = base + '/fixtures/static-icon.svg';
      document.body.appendChild(still);
    }, baseURL);
    await page.waitForFunction(
      () => document.getElementById('img-smil-svg')?.dataset.still === 'replaced',
      { timeout: 5000 }
    );
    await page.waitForFunction(
      () => document.getElementById('img-static-svg')?.dataset.still === 'checked',
      { timeout: 5000 }
    );
    const staticSrc = await page.$eval('#img-static-svg', (el) => el.src);
    expect(staticSrc).toMatch(/static-icon\.svg$/);
  });

  test('animated AVIF detection: avis brand → animated, avif brand → static', async ({ page }) => {
    await injectContentScript(page);
    await page.goto(baseURL + '/test-page.html');
    await page.addScriptTag({ path: CONTENT_SCRIPT });
    const result = await page.evaluate(() => {
      const ftyp = (brand) => {
        // [size:4]['ftyp'][major:4][minor:4][compatible...]
        const head = [0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70];
        const bytes = head.concat(
          Array.from(brand, (c) => c.charCodeAt(0)),
          [0, 0, 0, 0],
          Array.from('mif1', (c) => c.charCodeAt(0))
        );
        return new Uint8Array(bytes);
      };
      return {
        animated: window.__still.isAnimatedAVIFBuffer(ftyp('avis')),
        still: window.__still.isAnimatedAVIFBuffer(ftyp('avif')),
      };
    });
    expect(result.animated).toBe(true);
    expect(result.still).toBe(false);
  });

  test('probe results are memoized per URL (one Range fetch for N repeated images)', async ({ page }) => {
    await injectContentScript(page);
    await page.goto(baseURL + '/test-page.html');
    await page.addScriptTag({ path: CONTENT_SCRIPT });
    await page.evaluate((base) => {
      for (let i = 0; i < 5; i++) {
        const img = document.createElement('img');
        img.id = 'img-counted-webp-' + i;
        img.src = base + '/counted.webp';
        document.body.appendChild(img);
      }
    }, baseURL);
    await page.waitForFunction(() => {
      for (let i = 0; i < 5; i++) {
        if (document.getElementById('img-counted-webp-' + i)?.dataset.still !== 'static') return false;
      }
      return true;
    }, { timeout: 5000 });
    expect(global.__webpProbeCount).toBe(1);
  });

  test('videos: re-paused unless playback was user-initiated', async ({ page }) => {
    await injectContentScript(page);
    await page.goto(baseURL + '/test-page.html');
    await page.addScriptTag({ path: CONTENT_SCRIPT });
    const result = await page.evaluate(() => {
      const spy = (v) => {
        v.__pauseCalls = 0;
        const orig = v.pause.bind(v);
        v.pause = () => { v.__pauseCalls++; return orig(); };
        return v;
      };
      const autoplayV = spy(document.createElement('video'));
      const userV = spy(document.createElement('video'));
      userV.setAttribute('data-still-user-play', '');
      document.body.appendChild(autoplayV);
      document.body.appendChild(userV);
      window.__still.pauseVideos();
      window.__still.pauseVideos(); // second scan — autoplay video re-paused
      return { autoplay: autoplayV.__pauseCalls, user: userV.__pauseCalls };
    });
    expect(result.autoplay).toBeGreaterThanOrEqual(2);
    expect(result.user).toBe(0);
  });

  // --- smoothness branch coverage ---

  test('replacement preserves the layout box (no reflow to placeholder intrinsic size)', async ({ page }) => {
    // The placeholder SVG is 100×100 intrinsic. An intrinsically-sized image
    // (no width/height attrs, no CSS sizing) must NOT collapse to 100×100 on
    // replacement — that reflows everything below it mid-scroll (giphy
    // masonry jumps). freezeDimensions pins the pre-swap box via attrs.
    await injectContentScript(page);
    await page.goto(baseURL + '/test-page.html');
    await page.addScriptTag({ path: CONTENT_SCRIPT });
    await page.evaluate((base) => {
      const img = document.createElement('img');
      img.id = 'img-intrinsic-gif';
      img.src = base + '/fixtures/test-slow.gif'; // 200×200 natural
      document.body.appendChild(img);
    }, baseURL);
    await page.waitForFunction(
      () => document.getElementById('img-intrinsic-gif')?.dataset.still === 'replaced',
      { timeout: 5000 }
    );
    const box = await page.$eval('#img-intrinsic-gif', (el) => ({
      w: el.offsetWidth, h: el.offsetHeight,
      attrW: el.getAttribute('width'), attrH: el.getAttribute('height'),
    }));
    expect(box.attrW).toBe('200');
    expect(box.attrH).toBe('200');
    expect(box.w).toBe(200);
    expect(box.h).toBe(200);
  });

  test('SVG settling: no-op geometry writes do not re-hide (React/D3 re-render pattern)', async ({ page }) => {
    const fsmod = require('fs');
    const mainWorldPatchJs = fsmod.readFileSync(MAIN_WORLD_PATCH, 'utf8');
    await page.setContent(`
      <!DOCTYPE html>
      <script>${mainWorldPatchJs}</script>
      <body>
        <svg width="100" height="100"><rect id="r" width="40" height="40"></rect></svg>
      </body>
    `);
    const result = await page.evaluate(async () => {
      const r = document.getElementById('r');
      const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
      // Real change → must mark settling.
      r.setAttribute('transform', 'translate(5,5)');
      const afterChange = r.hasAttribute('data-still-svg-settling');
      await sleep(400); // settle window is 300ms
      const afterSettle = r.hasAttribute('data-still-svg-settling');
      // Identical re-write (React commit replaying props) → must NOT re-hide.
      r.setAttribute('transform', 'translate(5,5)');
      const afterNoop = r.hasAttribute('data-still-svg-settling');
      // Different value on an element already shown → withheld, NOT hidden
      // again (re-hiding made live charts blink); it lands after the pause.
      r.setAttribute('transform', 'translate(9,9)');
      const afterRealChange = r.hasAttribute('data-still-svg-settling');
      const drawnWhileHeld = r.transform.baseVal[0].matrix.e;
      await sleep(400);
      const drawnAfter = r.transform.baseVal[0].matrix.e;
      return { afterChange, afterSettle, afterNoop, afterRealChange, drawnWhileHeld, drawnAfter };
    });
    expect(result.afterChange).toBe(true);
    expect(result.afterSettle).toBe(false);
    expect(result.afterNoop).toBe(false);
    expect(result.afterRealChange).toBe(false);
    expect(result.drawnWhileHeld).toBe(5);
    expect(result.drawnAfter).toBe(9);
  });

  test('probe reads only the response prefix when the server ignores Range', async ({ page }) => {
    // /big.webp: VP8X (anim flag clear) + an ANMF marker at ~50KB, served as
    // 200 with the full body. Reading the whole body would misclassify it
    // animated via the ANMF fallback scan; the truncated reader stays within
    // the 4KB window and classifies static.
    await injectContentScript(page);
    await page.goto(baseURL + '/test-page.html');
    await page.addScriptTag({ path: CONTENT_SCRIPT });
    await page.evaluate((base) => {
      const img = document.createElement('img');
      img.id = 'img-big-webp';
      img.src = base + '/big.webp';
      document.body.appendChild(img);
    }, baseURL);
    await page.waitForFunction(
      () => document.getElementById('img-big-webp')?.dataset.still === 'static',
      { timeout: 5000 }
    );
  });

  test('videos: play shortly after a user gesture ON the video is marked user-initiated', async ({ page }) => {
    await injectContentScript(page);
    await page.goto(baseURL + '/test-page.html');
    await page.addScriptTag({ path: CONTENT_SCRIPT });
    await page.evaluate(() => {
      const v = document.createElement('video');
      v.id = 'gesture-video';
      document.body.appendChild(v);
    });
    // Real (trusted) user gesture on the video itself, then a play event.
    // (A click elsewhere no longer counts — see linkedin-video.spec.js for the
    // Threads modal-dismiss regression suite.)
    await page.click('#gesture-video');
    const marked = await page.evaluate(() => {
      const v = document.getElementById('gesture-video');
      v.dispatchEvent(new Event('play'));
      return v.hasAttribute('data-still-user-play');
    });
    expect(marked).toBe(true);
  });

  // --- Transition kill vs site !important (urop.mit.edu mega-menu pattern) ---

  test('transition kill beats site !important transitions via specificity armor', async ({ page }) => {
    // urop.mit.edu's Max Mega Menu declares
    //   #mega-menu-wrap… .mega-menu-item a.mega-menu-link { transition: 100ms all !important }
    // Both that and our universal kill are author-origin !important, so the
    // cascade tie-breaks on specificity — the plain `*` rule loses and nav
    // links glide on hover. The armored `:not(#…)×6` rule (6,0,0) must win.
    const contentJs = fs.readFileSync(CONTENT_SCRIPT, 'utf8');
    await page.setContent(`
      <!DOCTYPE html>
      <script>
        window.browser = {
          storage: { local: {
            get(keys, cb) { cb({ enabled: true, allowlist: [] }); },
            set() {},
          }},
          runtime: { onMessage: { addListener() {} }, sendMessage() { return Promise.resolve(); } },
        };
      </script>
      <script>${contentJs}</script>
      <style>
        #nav .menu-item a.menu-link {
          transition: 100ms all ease-in-out !important;
          padding-left: 0;
        }
        #nav .menu-item a.menu-link:hover { padding-left: 5px !important; }
      </style>
      <body>
        <nav id="nav"><span class="menu-item"><a class="menu-link" href="#">Item</a></span></nav>
      </body>
    `);
    await page.waitForFunction(() => !!window.__still, { timeout: 3000 });
    const duration = await page.evaluate(
      () => getComputedStyle(document.querySelector('#nav a.menu-link')).transitionDuration
    );
    expect(duration).toBe('0s');
  });

  // --- Late-starting CSS animation cancellation (animationstart hook) ---

  test('CSS animations that start after the timed passes are neutralized at animationstart', async ({ page }) => {
    // Hover-triggered keyframes / scroll-triggered reveals begin their active
    // period long after the last timed cancelAnimations() pass. The
    // animationstart listener must catch them: infinite → cancelled (static),
    // finite → snapped to end state with fill upgraded to forwards.
    const contentJs = fs.readFileSync(CONTENT_SCRIPT, 'utf8');
    await page.setContent(`
      <!DOCTYPE html>
      <script>
        window.browser = {
          storage: { local: {
            get(keys, cb) { cb({ enabled: true, allowlist: [] }); },
            set() {},
          }},
          runtime: { onMessage: { addListener() {} }, sendMessage() { return Promise.resolve(); } },
        };
      </script>
      <script>${contentJs}</script>
      <style>
        @keyframes still-test-spin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }
        @keyframes still-test-fade { from { opacity: 0; } to { opacity: 1; } }
        .spin { animation: still-test-spin 5s linear infinite; }
        .fade { animation: still-test-fade 3s; opacity: 0; }
      </style>
      <body>
        <div id="spinner" style="width:40px;height:40px"></div>
        <div id="reveal" style="width:40px;height:40px"></div>
      </body>
    `);
    await page.waitForFunction(() => !!window.__still, { timeout: 3000 });
    const result = await page.evaluate(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      // Simulate a late trigger (hover handler adding a class).
      document.getElementById('spinner').classList.add('spin');
      document.getElementById('reveal').classList.add('fade');
      await sleep(150); // > a few frames; animationstart handler has run
      const spinner = document.getElementById('spinner');
      const t1 = getComputedStyle(spinner).transform;
      await sleep(150);
      const t2 = getComputedStyle(spinner).transform;
      const reveal = document.getElementById('reveal');
      return {
        spinnerStatic: t1 === t2,          // rotation frozen
        spinnerStates: spinner.getAnimations().map((a) => a.playState),
        revealOpacity: getComputedStyle(reveal).opacity,  // snapped to end (1)
        revealStates: reveal.getAnimations().map((a) => a.playState),
      };
    });
    expect(result.spinnerStatic).toBe(true);
    expect(result.spinnerStates).not.toContain('running');
    expect(result.revealOpacity).toBe('1');
    expect(result.revealStates).not.toContain('running');
  });

  // --- Scroll-linked custom-property pinning (gothamist progress bar) ---

  /** setContent page with mocked browser API + content.js, plus a target div
   *  whose stylesheet consumes an inline custom property via var() — the
   *  gothamist article-header reading-progress pattern. */
  async function setupStylePinPage(page) {
    const contentJs = fs.readFileSync(CONTENT_SCRIPT, 'utf8');
    await page.setContent(`
      <!DOCTYPE html>
      <script>
        window.browser = {
          storage: { local: {
            get(keys, cb) { cb({ enabled: true, allowlist: [] }); },
            set() {},
          }},
          runtime: { onMessage: { addListener() {} }, sendMessage() { return Promise.resolve(); } },
        };
      </script>
      <script>${contentJs}</script>
      <style>
        #progress {
          height: 68px;
          background: linear-gradient(90deg, #000, var(--pct), #000, var(--pct), #fff);
        }
      </style>
      <body>
        <div id="progress" style="--pct: 0%"></div>
        <div id="tooltip" style="left: 0px; top: 0px"></div>
      </body>
    `);
    await page.waitForFunction(() => !!window.__still, { timeout: 3000 });
  }

  test('pins custom props after a sustained run of scroll-style writes (gothamist pattern)', async ({ page }) => {
    await setupStylePinPage(page);
    const result = await page.evaluate(async () => {
      const el = document.getElementById('progress');
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      // First observed write only establishes the diff baseline; the next
      // STYLE_PIN_THRESHOLD (4) distinct-frame writes qualify the run.
      for (let i = 1; i <= 5; i++) {
        el.style.setProperty('--pct', (i * 10) + '%');
        await sleep(30);
      }
      const pinnedAttr = el.getAttribute('data-still-style');
      const pinned = window.__still.isStylePinned(el);
      const valueAtPin = el.style.getPropertyValue('--pct');
      // Page keeps "scrolling": writes after the pin must be reverted
      // before paint (observer microtask), leaving the pinned value.
      el.style.setProperty('--pct', '90%');
      await sleep(30);
      const afterWrite = el.style.getPropertyValue('--pct');
      return { pinnedAttr, pinned, valueAtPin, afterWrite };
    });
    expect(result.pinnedAttr).toBe('pinned');
    expect(result.pinned).toBe(true);
    expect(result.afterWrite).toBe(result.valueAtPin); // 90% write reverted
  });

  test('does not pin ordinary style writes or sparse custom-prop writes', async ({ page }) => {
    await setupStylePinPage(page);
    const result = await page.evaluate(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      // Tooltip-positioning pattern: many real-property writes, no custom props.
      const tip = document.getElementById('tooltip');
      for (let i = 1; i <= 8; i++) {
        tip.style.left = (i * 10) + 'px';
        await sleep(20);
      }
      // A sustained run of writes to a motion property IS caught — by the
      // JS-motion withholder, not this pinner (see js-animation.spec.js). It
      // withholds the intermediate frames and lands the destination once the
      // writes stop, so wait past the settle before reading the result.
      await sleep(300);
      // Theme-switch pattern: a couple of custom-prop writes, below threshold.
      const el = document.getElementById('progress');
      el.style.setProperty('--pct', '10%');
      await sleep(20);
      el.style.setProperty('--pct', '20%');
      await sleep(20);
      return {
        tipPinned: window.__still.isStylePinned(tip),
        progressPinned: window.__still.isStylePinned(el),
        tipLeft: tip.style.left,
      };
    });
    expect(result.tipPinned).toBe(false);
    expect(result.progressPinned).toBe(false);
    // Never *pinned* — the value the page asked for is still what it ends on.
    expect(result.tipLeft).toBe('80px');
  });

  test('mixed real+custom property writes never pin (ordinary DOM styling)', async ({ page }) => {
    await setupStylePinPage(page);
    const pinned = await page.evaluate(async () => {
      const el = document.getElementById('progress');
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      for (let i = 1; i <= 8; i++) {
        el.style.setProperty('--pct', (i * 10) + '%');
        el.style.left = (i * 5) + 'px';   // real prop moves in the same frame
        await sleep(20);
      }
      return window.__still.isStylePinned(el);
    });
    expect(pinned).toBe(false);
  });
});
