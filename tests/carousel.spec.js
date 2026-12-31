// @ts-check
// Picture carousels (user report 2026-12-31, instagram.com): clicking the
// right arrow showed the next picture, then one too far, then came back; and a
// video in the set sometimes started playing.
//
// The page below moves its strip the way Instagram's own carousel does
// (PolarisHSnapScroll, read from its public pages): slide with a CSS-transitioned
// transform, then after the duration clear the transform and set scrollLeft to
// the target in the same task.
const { test, expect } = require('@playwright/test');
const path = require('path');
const fs = require('fs');

const CONTENT_SCRIPT = path.resolve(__dirname, '..', 'web-extension', 'content.js');
const MAIN_WORLD_PATCH = path.resolve(__dirname, '..', 'web-extension', 'main-world-patch.js');
const WEBM = fs.readFileSync(path.resolve(__dirname, 'fixtures', 'test-video.webm'));
const ORIGIN = 'https://pictures.example';

// Slides: picture, VIDEO, picture, VIDEO, picture. `duration` is how long the
// page waits before handing the slide over to scrollLeft.
const page_ = (duration) => `<!doctype html><html><body style="margin:0">
  <div id="post" style="position:relative;width:468px;height:468px">
    <div id="scroller" style="width:468px;height:468px;overflow-x:auto;overflow-y:hidden">
      <div id="strip" style="display:flex;width:2340px;height:468px"></div>
    </div>
    <button id="prev" aria-label="Go back" style="position:absolute;left:8px;top:206px;width:40px;height:56px"></button>
    <button id="next" aria-label="Weiter" style="position:absolute;right:8px;top:206px;width:40px;height:56px"></button>
  </div>
  <button id="other" style="margin-top:200px">elsewhere</button>
  <script>
    const W = 468, strip = document.getElementById('strip'), sc = document.getElementById('scroller');
    for (let i = 0; i < 5; i++) {
      const v = i % 2 === 1, el = document.createElement(v ? 'video' : 'div');
      el.id = 's' + i; el.style.cssText = 'flex:none;width:468px;height:468px;object-fit:cover';
      if (v) { el.muted = true; el.loop = true; el.playsInline = true; el.src = '/v.webm?' + i;
        el.addEventListener('click', () => el.play().catch(() => {})); }
      strip.appendChild(el);
    }
    let index = 0, timer = null;
    const commit = () => {
      timer = null;
      strip.style.transition = ''; strip.style.transform = ''; strip.style.willChange = '';
      sc.scrollLeft = index * W;
      document.querySelectorAll('video').forEach((v) => {
        if (v.id === 's' + index) v.play().catch(() => {}); else v.pause();
      });
    };
    const go = (d) => {
      index = Math.max(0, Math.min(4, index + d));
      history.replaceState({}, '', '/p/abc/?img_index=' + (index + 1));
      strip.style.transition = 'transform ${duration}ms ease';
      strip.style.transform = 'translateX(' + (sc.scrollLeft - index * W) + 'px)';
      clearTimeout(timer); timer = setTimeout(commit, ${duration});
    };
    document.getElementById('next').onclick = () => go(1);
    document.getElementById('prev').onclick = () => go(-1);
    document.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowRight') go(1); if (e.key === 'ArrowLeft') go(-1);
    });
    // Finger swipe, as PolarisHSnapScroll does it: follow the finger with a
    // transform, then slide the rest of the way and hand over to scrollLeft.
    let x0 = 0, dx = 0, swiping = false;
    sc.addEventListener('touchstart', (e) => { x0 = e.touches[0].clientX; dx = 0; });
    sc.addEventListener('touchmove', (e) => { e.preventDefault(); swiping = true;
      dx = e.touches[0].clientX - x0;
      requestAnimationFrame(() => { if (swiping) strip.style.transform = 'translateX(' + dx + 'px)'; });
    }, { passive: false });
    sc.addEventListener('touchend', () => { if (swiping) { swiping = false; go(dx < 0 ? 1 : -1); } });
    // Every distinct on-screen strip position, frame by frame.
    window.sample = () => { window.__pos = []; const f = () => {
      const x = Math.round(strip.getBoundingClientRect().x);
      if (__pos[__pos.length - 1] !== x) __pos.push(x);
      requestAnimationFrame(f); }; f(); };
  </script>
</body></html>`;

async function setup(page, duration = 600) {
  await page.route(ORIGIN + '/**', (route) => {
    if (new URL(route.request().url()).pathname === '/v.webm') {
      return route.fulfill({ status: 200, contentType: 'video/webm', body: WEBM });
    }
    return route.fulfill({ status: 200, contentType: 'text/html', body: page_(duration) });
  });
  await page.addInitScript(() => {
    window.browser = {
      storage: { local: { get(k, cb) { cb({ enabled: true, allowlist: [] }); }, set() {} } },
      runtime: { onMessage: { addListener() {} }, sendMessage() { return Promise.resolve(); },
        getURL(p) { return 'http://127.0.0.1:1/' + p; } },
    };
  });
  await page.goto(ORIGIN + '/p/abc/');
  await page.addScriptTag({ path: MAIN_WORLD_PATCH });
  await page.addScriptTag({ path: CONTENT_SCRIPT });
  await page.waitForTimeout(200);
  await page.evaluate(() => window.sample());
}
const positions = (page) => page.evaluate(() => window.__pos);
const played = (page, id) => page.evaluate((i) => {
  const v = document.getElementById(i); return !v.paused || v.currentTime > 0.05;
}, id);

test('a click on the arrow moves one picture, once', async ({ page }) => {
  await setup(page);
  await page.click('#next');
  await page.waitForTimeout(1100);
  expect(await positions(page)).toEqual([0, -468]);
  await page.click('#next');
  await page.waitForTimeout(1100);
  expect(await positions(page)).toEqual([0, -468, -936]);
  await page.click('#prev');
  await page.waitForTimeout(1100);
  expect(await positions(page)).toEqual([0, -468, -936, -468]);
});

test('clicking through quickly never overshoots and ends on the right picture', async ({ page }) => {
  await setup(page);
  for (let i = 0; i < 4; i++) { await page.click('#next'); await page.waitForTimeout(150); }
  await page.waitForTimeout(1800);
  const pos = await positions(page);
  expect(pos[pos.length - 1]).toBe(-4 * 468);
  expect(pos).toEqual([...pos].sort((a, b) => b - a)); // only ever forward
});

test('a hand-over that comes while the first write is still held lands correctly', async ({ page }) => {
  await setup(page, 30);
  await page.click('#next');
  await page.waitForTimeout(600);
  expect(await positions(page)).toEqual([0, -468]);
});

test('dropping only the transition does not lose the move', async ({ page }) => {
  await setup(page);
  await page.evaluate(() => {
    const s = document.getElementById('strip');
    s.style.transition = 'transform 1s'; s.style.transform = 'translateX(-100px)';
    setTimeout(() => { s.style.transition = ''; }, 25);
  });
  await page.waitForTimeout(500);
  expect(await positions(page)).toEqual([0, -100]);
});

test('a value switched on and off forever is still held', async ({ page }) => {
  await setup(page);
  await page.evaluate(() => {
    const s = document.getElementById('strip'); let on = false;
    setInterval(() => { on = !on; s.style.transform = on ? 'translateX(-30px)' : ''; }, 120);
  });
  await page.waitForTimeout(1500);
  const before = (await positions(page)).length;
  await page.waitForTimeout(1500);
  expect((await positions(page)).length).toBe(before);
});

test('paging onto a video does not play it', async ({ page }) => {
  await setup(page);
  await page.click('#next'); // lands on the video, under the pointer
  await page.waitForTimeout(1200);
  expect(await played(page, 's1')).toBe(false);
  await page.click('#next'); await page.waitForTimeout(150);
  await page.click('#next'); // through a picture onto the second video
  await page.waitForTimeout(1200);
  expect(await played(page, 's3')).toBe(false);
});

test('arrow keys, and Enter on the arrow, do not play it either', async ({ page }) => {
  await setup(page);
  await page.click('#other');
  await page.keyboard.press('ArrowRight');
  await page.waitForTimeout(1000);
  expect(await played(page, 's1')).toBe(false);
  await page.keyboard.press('ArrowRight');
  await page.waitForTimeout(800);
  await page.focus('#next');
  await page.keyboard.press('Enter');
  await page.waitForTimeout(1000);
  expect(await played(page, 's3')).toBe(false);
});

test('clicking the video itself still plays it, and coming back does not', async ({ page }) => {
  await setup(page);
  await page.click('#next');
  await page.waitForTimeout(900);
  await page.mouse.click(234, 234);
  await page.waitForFunction(() => !document.getElementById('s1').paused, null, { timeout: 3000 });
  await page.click('#next');
  await page.waitForTimeout(900);
  const t = await page.evaluate(() => { const v = document.getElementById('s1'); v.currentTime = 0; return v.paused; });
  expect(t).toBe(true);
  await page.click('#prev');
  await page.waitForTimeout(900);
  expect(await page.evaluate(() => document.getElementById('s1').paused)).toBe(true);
});

test.describe('on a touch screen', () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 468, height: 800 } });

  test('tapping the arrow moves once and plays nothing', async ({ page }) => {
    await setup(page);
    await page.tap('#next');
    await page.waitForTimeout(1200);
    expect(await positions(page)).toEqual([0, -468]);
    expect(await played(page, 's1')).toBe(false);
  });

  test('swiping never goes past the next picture and plays nothing', async ({ page }) => {
    await setup(page);
    const cdp = await page.context().newCDPSession(page);
    const touch = (type, x) => cdp.send('Input.dispatchTouchEvent',
      { type, touchPoints: x === null ? [] : [{ x, y: 234 }] });
    for (const [end, video] of [[-468, 's1'], [-936, null], [-1404, 's3']]) {
      await page.evaluate(() => { window.__pos.length = 0; });
      await touch('touchStart', 380);
      for (let x = 370; x >= 120; x -= 25) { await touch('touchMove', x); await page.waitForTimeout(16); }
      await touch('touchEnd', null);
      await page.waitForTimeout(1200);
      const pos = await positions(page);
      expect(pos[pos.length - 1]).toBe(end);
      expect(Math.min(...pos)).toBe(end); // no overshoot
      if (video) expect(await played(page, video)).toBe(false);
    }
  });

  test('tapping a video still plays it', async ({ page }) => {
    await setup(page);
    await page.tap('#next');
    await page.waitForTimeout(900);
    await page.touchscreen.tap(234, 234);
    await page.waitForFunction(() => !document.getElementById('s1').paused, null, { timeout: 3000 });
  });
});
