// @ts-check
// Geometry changes on an SVG element that is already on screen. Still used to
// hide the element for 300ms on every change, so anything updating a few times
// a second (clock hands, live charts) blinked on and off. Those writes are now
// withheld and land in one step instead; the element is never hidden again.
const { test, expect } = require('@playwright/test');
const path = require('path');

const MAIN_WORLD_PATCH = path.resolve(__dirname, '..', 'web-extension', 'main-world-patch.js');

const HTML = `<!doctype html><html><head>
<style>svg [data-still-svg-settling] { visibility: hidden !important; }</style></head><body>
<svg width="120" height="120"><g id="light"><rect width="20" height="60"/></g></svg><div id="host"></div>
<script>
  const root = document.getElementById('host').attachShadow({ mode: 'open' });
  root.innerHTML = '<svg width="120" height="120"><g id="s"><rect width="20" height="60"/></g></svg>';
  window.__els = { light: document.getElementById('light'), shadow: root.getElementById('s') };
  window.__drawn = (el) => el.transform.baseVal.length ? el.transform.baseVal[0].matrix.e : 0;
  // First draw, then wait until it has settled and is showing.
  window.__settle = async (el) => {
    el.setAttribute('transform', 'translate(1 0)');
    await new Promise((r) => setTimeout(r, 450));
  };
</script></body></html>`;

test.describe('SVG geometry updates on a visible element', () => {
  test.beforeEach(async ({ page }) => {
    await page.addInitScript({ path: MAIN_WORLD_PATCH });
    await page.goto('data:text/html,' + encodeURIComponent(HTML));
  });

  for (const where of ['light', 'shadow']) {
    for (const every of [350, 500]) {
      test(`${where} DOM: updating every ${every}ms never blinks, and the updates still land`, async ({ page }) => {
        const r = await page.evaluate(async ({ where, every }) => {
          const el = window.__els[where];
          await window.__settle(el);
          let n = 1, hidden = 0;
          const drawn = new Set();
          const timer = setInterval(() => el.setAttribute('transform', `translate(${++n} 0)`), every);
          const t0 = performance.now();
          await new Promise((done) => (function tick() {
            if (getComputedStyle(el).visibility === 'hidden') hidden++;
            drawn.add(window.__drawn(el));
            if (performance.now() - t0 < 2200) requestAnimationFrame(tick); else done(null);
          })());
          clearInterval(timer);
          return { hidden, drawn: drawn.size };
        }, { where, every });
        expect(r.hidden).toBe(0);
        expect(r.drawn).toBeGreaterThan(2);
      });
    }
  }

  test('a fast animation paints no intermediate step and lands on its last value', async ({ page }) => {
    const r = await page.evaluate(async () => {
      const el = window.__els.light;
      await window.__settle(el);
      const seen = new Set(), reads = [];
      for (let i = 2; i <= 40; i++) {
        el.setAttribute('transform', `translate(${i} 0)`);
        reads.push(el.getAttribute('transform') === `translate(${i} 0)`);
        await new Promise(requestAnimationFrame);
        seen.add(window.__drawn(el));
      }
      const visible = getComputedStyle(el).visibility;
      await new Promise((r) => setTimeout(r, 450));
      return { seen: [...seen], readsOk: reads.every(Boolean), visible, end: window.__drawn(el),
               held: window.__stillSvg.heldCount() };
    });
    expect(r).toEqual({ seen: [1], readsOk: true, visible: 'visible', end: 40, held: 0 });
  });

  test('removeAttribute during a hold wins over the withheld value', async ({ page }) => {
    const r = await page.evaluate(async () => {
      const el = window.__els.light;
      await window.__settle(el);
      el.setAttribute('transform', 'translate(50 0)');
      el.removeAttribute('transform');
      const now = el.getAttribute('transform');
      await new Promise((r) => setTimeout(r, 450));
      return { now, later: el.getAttribute('transform') };
    });
    expect(r).toEqual({ now: null, later: null });
  });

  test('turning Still off applies withheld values at once and stops withholding', async ({ page }) => {
    const r = await page.evaluate(async () => {
      const el = window.__els.light;
      await window.__settle(el);
      el.setAttribute('transform', 'translate(50 0)');
      const before = window.__drawn(el);
      document.documentElement.setAttribute('data-still-off', '');
      await Promise.resolve();
      const off = window.__drawn(el);
      el.setAttribute('transform', 'translate(60 0)');
      return { before, off, live: window.__drawn(el) };
    });
    expect(r).toEqual({ before: 1, off: 50, live: 60 });
  });

  test('writing each value twice does not slip it past the hold', async ({ page }) => {
    const r = await page.evaluate(async () => {
      const el = window.__els.light;
      await window.__settle(el);
      const seen = new Set();
      for (let n = 10; n < 60; n++) {
        el.setAttribute('transform', `translate(${n} 0)`);
        el.setAttributeNS(null, 'transform', `translate(${n} 0)`);
        el.setAttribute('transform', `translate(${n} 0)`);
        await new Promise(requestAnimationFrame);
        seen.add(window.__drawn(el));
      }
      await new Promise((r) => setTimeout(r, 450));
      return { seen: [...seen], final: window.__drawn(el) };
    });
    expect(r.seen).toEqual([1]);
    expect(r.final).toBe(59);
  });
});
