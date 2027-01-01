// @ts-check
// GIF blocking at the network (background.js syncGifRule) and the first-frame
// pictures shown instead (content.js showGifStill / showStyleStills). Loads the
// real unpacked extension, because the rule is applied by the browser.
//
// The animated GIF is red in its first frame and blue in its second, so red
// means "first frame", blue means it moved, and white means nothing is shown.
const { test, expect, chromium } = require('@playwright/test');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const sharp = require('sharp');

const EXT = path.resolve(__dirname, '..', 'web-extension');
const BOX = 'style="width:40px;height:40px;margin:0"';

const solid = (w, h, ...colors) => Buffer.concat(colors.map((c) => Buffer.alloc(w * h * 3, Buffer.from(c))));
const RED = [255, 0, 0], BLUE = [0, 0, 255], GREEN = [0, 128, 0];
async function gif(w, h, ...colors) {
  return sharp(solid(w, h, ...colors), { raw: { width: w, height: h * colors.length, channels: 3, pageHeight: h } })
    .gif({ delay: colors.map(() => 80), loop: 0 }).toBuffer();
}

// A pile of two pictures in one place, the first in front.
const PILE = (item) => `<style>#p { position: relative } #p > * { position: absolute; left: 0; top: 0 } .off { display: none }</style>
  <div id="p">${item(0)}${item(1).replace(/^<(\w+)/, '<$1 data-second')}</div>`;

let server, base, context, worker, files, hits;
const PAGES = {
  '/img': '<img id="t" src="/anim.gif">',
  '/noext': '<img id="t" src="/anim">',
  '/jpg': '<img id="t" src="/really-a-gif.jpg">',
  '/still': '<img id="t" src="/static.gif">',
  '/srcset': '<picture><source srcset="/anim.gif"><img id="t" src="/static.png"></picture>',
  '/shadow': '<div id="t"></div><script>t.attachShadow({mode:"open"}).innerHTML = \'<img src="/anim.gif" style="display:block">\'</script>',
  '/body': '<style>body { background: url(/static.gif) }</style>',
  '/before': `<style>#t::before { content: ""; display: block; height: 40px; background: url(/anim) }</style><div id="t" ${BOX}></div>`,
  '/content': `<style>#t::before { content: url(/anim.gif) }</style><div id="t" ${BOX}></div>`,
  '/main': `<main id="t" style="width:40px;height:40px;background:url(/anim.gif)"></main>`,
  '/div': `<div id="t" style="width:40px;height:40px;background:url(/anim.gif)"></div>`,
  '/button': '<input type="image" id="t" src="/anim.gif" style="display:block">',
  '/svg': '<svg id="t" width="40" height="40" style="display:block"><image href="/anim.gif" width="40" height="40"/></svg>',
  '/wrap': '<div id="w"><img src="/f0.gif" width="40" height="40" style="display:block"></div>',
  '/shadowwrap': '<div id="t"></div><script>t.attachShadow({mode:"open"}).innerHTML = \'<div><img src="/f0.gif" style="display:block"></div>\'</script>',
  '/bgwrap': `<div id="w"><div ${BOX.slice(0, -1)};background:url(/f0.gif)"></div></div>`,
  '/stack': PILE((n) => `<img src="/f${n}.gif">`),
  '/slides': PILE((n) => `<div class="s"><a><img src="/f${n}.gif"></a></div>`),
  '/bgstack': PILE((n) => `<div style="width:40px;height:40px;background:url(/f${n}.gif)"></div>`),
  '/shadowstack': `<div id="t"></div><script>t.attachShadow({mode:"open"}).innerHTML = '<div id="p" style="position:relative">' +
    [0, 1].map((n) => '<img src="/f' + n + '.gif" style="position:absolute;left:0;top:0;opacity:' + (n ? 0 : 1) + '">').join('') + '</div>'</script>`,
  '/spacer': '<img id="t" src="/spacer.gif"><img id="t2" src="/spacer.gif" width="30" height="5">',
  '/gone': '<img id="t" src="/once.gif">',
};

test.beforeAll(async () => {
  const anim = await gif(40, 40, RED, BLUE);
  files = {
    '/anim.gif': anim, '/anim': anim, '/really-a-gif.jpg': anim, '/once.gif': anim,
    '/static.gif': await gif(40, 40, GREEN),
    // Frames of a loop, with and without a telling address.
    '/f0.gif': anim, '/f1.gif': await gif(40, 40, GREEN, BLUE), '/f0': anim, '/f1': await gif(40, 40, GREEN, BLUE),
    '/spacer.gif': Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64'),
    '/photo': await sharp(solid(40, 40, GREEN), { raw: { width: 40, height: 40, channels: 3 } }).png().toBuffer(),
    '/photo.png': await sharp(solid(40, 40, GREEN), { raw: { width: 40, height: 40, channels: 3 } }).png().toBuffer(),
    '/static.png': fs.readFileSync(path.join(__dirname, 'fixtures', 'static.png')),
  };
  hits = {};
  server = http.createServer((req, res) => {
    const url = (req.url || '').split('?')[0];
    hits[url] = (hits[url] || 0) + 1;
    if (PAGES[url]) {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      return res.end('<!doctype html><body style="margin:0;background-color:#fff">' + PAGES[url]);
    }
    if (!files[url] || (url === '/once.gif' && hits[url] > 1)) { res.writeHead(404); return res.end(); }
    res.writeHead(200, {
      'Content-Type': url.endsWith('.png') || url === '/photo' ? 'image/png' : 'image/gif',
      'Content-Length': files[url].length, 'Cache-Control': 'no-store',
    });
    res.end(files[url]);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', () => r(null)));
  base = `http://127.0.0.1:${server.address().port}`;
  context = await chromium.launchPersistentContext(fs.mkdtempSync(path.join(os.tmpdir(), 'still-ext-')), {
    channel: 'chromium', headless: true, viewport: { width: 300, height: 200 },
    args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`],
  });
  worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
});
test.afterAll(async () => { await context?.close(); await new Promise((r) => server.close(r)); });

async function setState(state) {
  await worker.evaluate((s) => chrome.storage.local.set(s), { enabled: true, allowlist: [], ...state });
  const host = (state.allowlist || [])[0];
  await expect.poll(() => worker.evaluate(async () => {
    const [rule] = await chrome.declarativeNetRequest.getDynamicRules();
    return rule ? (rule.condition.excludedInitiatorDomains || [])[0] || 'on' : 'off';
  })).toBe(state.enabled === false ? 'off' : host || 'on');
}
test.beforeEach(() => setState({}));

async function open(url) {
  const page = await context.newPage();
  await page.goto(base + url);
  return page;
}
// The colour at (20, 20), as a name.
async function colour(page) {
  const png = await page.screenshot({ clip: { x: 20, y: 20, width: 1, height: 1 }, animations: 'allow' });
  const [r, g, b] = await sharp(png).removeAlpha().raw().toBuffer();
  if (r > 200 && g > 200 && b > 200) return 'white';
  if (r > 150 && g < 100 && b < 100) return 'red';
  if (b > 150 && r < 100 && g < 100) return 'blue';
  if (g > 90 && r < 80 && b < 80) return 'green';
  return `${r},${g},${b}`;
}
async function coloursOverTime(page, n = 6) {
  const seen = new Set();
  for (let i = 0; i < n; i++) { seen.add(await colour(page)); await page.waitForTimeout(45); }
  return [...seen];
}

for (const url of ['/img', '/noext', '/jpg', '/srcset', '/shadow', '/before', '/content', '/main', '/div', '/button', '/svg']) {
  test(`${url.slice(1)}: an animated GIF shows its first frame and never moves`, async () => {
    const page = await open(url);
    const early = await coloursOverTime(page, 4); // while loading
    expect(early).not.toContain('blue');
    await expect.poll(() => colour(page)).toBe('red');
    expect(await coloursOverTime(page)).toEqual(['red']);
    await page.close();
  });
}

test('without the extension rule the same page does move (the test can fail)', async () => {
  await setState({ enabled: false });
  const page = await open('/img');
  await page.waitForTimeout(200);
  expect(await coloursOverTime(page, 12)).toEqual(expect.arrayContaining(['red', 'blue']));
  await page.close();
});

test('a GIF that does not move is still shown, as an image and as a page background', async () => {
  for (const url of ['/still', '/body']) {
    const page = await open(url);
    await expect.poll(() => colour(page), url).toBe('green');
    await page.close();
  }
});

test('an unsized image keeps the GIF\'s own size', async () => {
  const page = await open('/img');
  await expect.poll(() => colour(page)).toBe('red');
  expect(await page.$eval('#t', (el) => [el.offsetWidth, el.offsetHeight])).toEqual([40, 40]);
  await page.close();
});

test('1x1 spacers are left alone and not requested a second time', async () => {
  hits['/spacer.gif'] = 0;
  const page = await open('/spacer');
  await page.waitForTimeout(500);
  const s = await page.evaluate(() => ['t', 't2'].map((id) => {
    const el = /** @type {HTMLImageElement} */ (document.getElementById(id));
    return [el.naturalWidth, el.offsetWidth, el.offsetHeight, el.src.endsWith('/spacer.gif')];
  }));
  expect(s).toEqual([[1, 1, 1, true], [1, 30, 5, true]]);
  expect(hits['/spacer.gif']).toBeLessThanOrEqual(2);
  await page.close();
});

test('the page can move on to another picture, and back to a GIF', async () => {
  const page = await open('/img');
  await expect.poll(() => colour(page)).toBe('red');
  await page.evaluate(() => { document.querySelector('img').src = '/static.gif'; });
  await expect.poll(() => colour(page)).toBe('green');
  await page.evaluate(() => { document.querySelector('img').src = '/anim.gif?2'; });
  await expect.poll(() => colour(page)).toBe('red');
  expect(await coloursOverTime(page)).toEqual(['red']);
  await page.close();
});

test('one change in a shadow root shows the new first frame', async () => {
  const page = await open('/shadow');
  await expect.poll(() => colour(page)).toBe('red');
  await page.evaluate(() => { document.querySelector('#t').shadowRoot.querySelector('img').src = '/f1.gif'; });
  await expect.poll(() => colour(page)).toBe('green');
  await page.close();
});

test('a GIF replaced by a photo shows the photo', async () => {
  const page = await open('/img');
  await expect.poll(() => colour(page)).toBe('red');
  for (const url of ['/photo.png', '/photo']) {
    await page.evaluate((u) => { document.querySelector('img').src = u; }, url);
    await expect.poll(() => colour(page)).toBe('green');
    expect(await page.$eval('#t', (el) => new URL(el.src).pathname)).toBe(url);
    await page.evaluate(() => { document.querySelector('img').src = '/anim.gif'; });
    await expect.poll(() => colour(page)).toBe('red');
  }
  await page.close();
});

// Radar loops and slideshows: the first frames must not become an animation.
const SWITCHERS = {
  'img src': ['/img', (u) => { document.querySelector('img').src = u; }],
  'img srcset': ['/img', (u) => { document.querySelector('img').srcset = u; }],
  'source srcset': ['/srcset', (u) => { document.querySelector('source').srcset = u; }],
  'img src in a shadow root': ['/shadow', (u) => { document.querySelector('#t').shadowRoot.querySelector('img').src = u; }],
  'inline background': ['/div', (u) => { document.querySelector('#t').style.backgroundImage = `url(${u})`; }],
  'inline background on <main>': ['/main', (u) => { document.querySelector('#t').style.backgroundImage = `url(${u})`; }],
};
for (const [name, [url, change]] of Object.entries(SWITCHERS)) {
  for (const ext of ['.gif', '']) {
    test(`${name}, switching between GIFs (${ext || 'no extension'}): stays on one picture, then lands on the last`, async () => {
      const page = await open(url);
      await expect.poll(() => colour(page)).toBe('red');
      await page.evaluate(([src, ext]) => {
        const step = new Function('u', `(${src})(u)`);
        let n = 0;
        window.__loop = setInterval(() => step(`/f${++n % 2}${ext}`), 250);
        window.__finish = () => { clearInterval(window.__loop); step('/f1' + ext); };
      }, [change.toString(), ext]);
      expect(await coloursOverTime(page, 24)).toEqual(['red']);
      await page.evaluate(() => window.__finish());
      await expect.poll(() => colour(page)).toBe('green');
      await page.close();
    });
  }
}

// The same loops built from several elements. `step(n)` shows picture n.
const LOOPS = {
  'innerHTML': ['/wrap', (n, ext) => { document.querySelector('#w').innerHTML = `<img src="/f${n}${ext}" width="40" height="40" style="display:block">`; }],
  'innerHTML, unsized': ['/wrap', (n, ext) => { document.querySelector('#w').innerHTML = `<p style="margin:0"><img src="/f${n}${ext}" style="display:block"></p>`; }],
  'replaceWith': ['/wrap', (n, ext) => {
    const img = document.createElement('img'); img.src = `/f${n}${ext}`; img.style.display = 'block';
    document.querySelector('#w img').replaceWith(img);
  }],
  'append then remove': ['/wrap', (n, ext) => {
    const w = document.querySelector('#w'), img = new Image(); img.src = `/f${n}${ext}`; img.style.display = 'block';
    w.append(img); w.firstElementChild.remove();
  }],
  'kept elements put back in turn': ['/wrap', (n, ext) => {
    const w = document.querySelector('#w');
    window.__kept ||= [0, 1].map((k) => { const i = new Image(); i.src = `/f${k}${ext}`; i.style.display = 'block'; return i; });
    w.replaceChildren(window.__kept[n]);
  }],
  'innerHTML in a shadow root': ['/shadowwrap', (n, ext) => {
    document.querySelector('#t').shadowRoot.querySelector('div').innerHTML = `<img src="/f${n}${ext}" style="display:block">`;
  }],
  'replaced background elements': ['/bgwrap', (n) => {
    document.querySelector('#w').innerHTML = `<div style="width:40px;height:40px;background:url(/f${n}.gif)"></div>`;
  }],
};
const TOGGLES = {
  display: (n) => { [...document.querySelector('#p').children].forEach((e, i) => { e.style.display = i === n ? '' : 'none'; }); },
  visibility: (n) => { [...document.querySelector('#p').children].forEach((e, i) => { e.style.visibility = i === n ? 'visible' : 'hidden'; }); },
  opacity: (n) => { [...document.querySelector('#p').children].forEach((e, i) => { e.style.opacity = i === n ? '1' : '0'; }); },
  'z-index': (n) => { [...document.querySelector('#p').children].forEach((e, i) => { e.style.zIndex = i === n ? '2' : '1'; }); },
  class: (n) => { [...document.querySelector('#p').children].forEach((e, i) => { e.className = i === n ? '' : 'off'; }); },
  hidden: (n) => { [...document.querySelector('#p').children].forEach((e, i) => { e.style.display = ''; e.toggleAttribute('hidden', i !== n); }); },
};
for (const page of ['/stack', '/slides', '/bgstack']) {
  for (const [name, fn] of Object.entries(TOGGLES)) LOOPS[`${page.slice(1)} by ${name}`] = [page, fn];
}
LOOPS['stack in a shadow root'] = ['/shadowstack', (n) => {
  [...document.querySelector('#t').shadowRoot.querySelectorAll('img')].forEach((e, i) => { e.style.opacity = i === n ? '1' : '0'; });
}];
const EXTS = { innerHTML: ['.gif', ''], replaceWith: ['.gif', ''], 'append then remove': ['.gif', ''] };
for (const [name, [url, step]] of Object.entries(LOOPS)) {
  for (const ext of EXTS[name] || ['.gif']) {
    test(`loop of several elements, ${name} (${ext || 'no extension'}): stays on one picture, then lands on the last`, async () => {
      const page = await open(url);
      await page.evaluate(([src, ext]) => {
        const step = new Function('return ' + src)();
        window.__step = (n) => step(n, ext);
        window.__step(0);
      }, [step.toString(), ext]);
      await expect.poll(() => colour(page)).toBe('red');
      await page.waitForTimeout(500);
      await page.evaluate(() => { let n = 0; window.__loop = setInterval(() => window.__step(++n % 2), 250); });
      expect(await coloursOverTime(page, 24)).toEqual(['red']);
      await page.evaluate(() => { clearInterval(window.__loop); window.__step(1); });
      await expect.poll(() => colour(page)).toBe('green');
      // A single change, later, shows as well.
      await page.waitForTimeout(400);
      await page.evaluate(() => window.__step(0));
      await expect.poll(() => colour(page)).toBe('red');
      await page.close();
    });
  }
}

// Something else near the pile that never stops must not keep the old picture up.
const BUSY = {
  'an attribute on the wrapper': () => { const p = document.querySelector('#p'); p.dataset.tick = String(Date.now()); },
  'the wrapper\'s colour': () => { const p = document.querySelector('#p'); p.style.color = `rgb(${Date.now() % 255},0,0)`; },
  'the picture\'s own colour': () => { const p = document.querySelector('#p'); p.lastElementChild.style.color = `rgb(${Date.now() % 255},0,0)`; },
  'the picture pulsing': () => { const p = document.querySelector('#p'); p.lastElementChild.style.opacity = String(0.9 + (Date.now() % 10) / 100); },
  'the picture moving': () => { const p = document.querySelector('#p'); p.lastElementChild.style.transform = `translateX(${Date.now() % 7}px)`; },
};
for (const [name, tick] of Object.entries(BUSY)) {
  test(`one change in a pile lands while the page keeps changing ${name}`, async () => {
    const page = await open('/stack');
    await page.evaluate(TOGGLES.class, 0);
    await expect.poll(() => colour(page)).toBe('red');
    await page.evaluate((src) => { const tick = new Function('return ' + src)(); setInterval(() => tick(), 100); }, tick.toString());
    await page.waitForTimeout(500);
    await page.evaluate(TOGGLES.class, 1);
    await expect.poll(() => colour(page), { timeout: name.endsWith('pulsing') ? 6000 : 1500 }).toBe('green');
    await page.close();
  });
}

test('a GIF element replaced by a photo element shows the photo', async () => {
  for (const url of ['/photo.png', '/photo']) {
    const page = await open('/wrap');
    await expect.poll(() => colour(page)).toBe('red');
    await page.evaluate((u) => { document.querySelector('#w').innerHTML = `<img src="${u}" style="display:block">`; }, url);
    await expect.poll(() => colour(page)).toBe('green');
    expect(await page.$eval('#w img', (el) => new URL(el.src).pathname)).toBe(url);
    await page.close();
  }
});

test('a GIF that cannot be fetched again falls back to the pause picture', async () => {
  const page = await open('/gone');
  await expect.poll(() => page.$eval('#t', (el) => el.dataset.still)).toBe('replaced');
  await page.close();
});

test('an allowed site gets its GIFs untouched', async () => {
  await setState({ allowlist: ['127.0.0.1'] });
  for (const url of ['/img', '/noext', '/before']) {
    const page = await open(url);
    await page.waitForTimeout(200);
    expect(await coloursOverTime(page, 12), url).toEqual(expect.arrayContaining(['red', 'blue']));
    await page.close();
  }
});

test('a public page cannot read pictures from the user\'s own network', async () => {
  const ask = (url, origin) => worker.evaluate(
    ([u, o]) => gifStill(u, { origin: o }).then((r) => r.ok), [url, origin]);
  expect(await ask(base + '/static.gif', 'https://example.com')).toBe(false);
  expect(await ask(base + '/static.gif', 'http://127.0.0.1:1')).toBe(true);
  expect(await worker.evaluate(() => ['192.168.1.1', '10.0.0.2', '172.20.0.1', 'localhost', 'router', '[::1]', 'nas.local',
    'example.com', '172.40.0.1', '11.0.0.1'].map(isPrivateHost)))
    .toEqual([true, true, true, true, true, true, true, false, false, false]);
});
