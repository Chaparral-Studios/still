#!/usr/bin/env node
// Finds motion that Still misses, and names what is moving. TEXT ONLY: frames
// are compared in memory and never written to disk, so there is no recording
// or picture to stumble on.
//
// Unlike sweep.mts (whole-screen average, which a small spinner barely moves),
// this diffs lossless frames tile by tile, so a 16px spinner counts the same
// as a full-width video. Each moving area is traced back to an element.
//
// Per page: watch the load, then hold still at the top, middle and bottom.
//
// Usage: npx tsx tests/motion/find-missed.mts [url ...]
//          [--sites file.txt] [--view desktop|phone] [--out report.json]
//          [--ext web-extension] [--concurrency 3]
//        npx tsx tests/motion/find-missed.mts --self-test
//
// Exit code: 0 finished (with or without findings), 1 self-test failed or
// no page could be checked.

import { chromium, type ElementHandle, type Frame } from '@playwright/test';
import sharp from 'sharp';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';

const VALUE_FLAGS = ['sites', 'view', 'out', 'ext', 'concurrency'];
const flags: Record<string, string> = {};
const urls: string[] = [];
let selfTest = false;
for (let i = 2; i < process.argv.length; i++) {
  const a = process.argv[i];
  if (a === '--self-test') selfTest = true;
  else if (a.startsWith('--') && VALUE_FLAGS.includes(a.slice(2)) && process.argv[i + 1]) flags[a.slice(2)] = process.argv[++i];
  else if (/^https?:/.test(a)) urls.push(a);
  else { console.error(`unknown argument: ${a}`); process.exit(1); }
}
if (flags.sites) {
  for (const line of readFileSync(flags.sites, 'utf8').split('\n')) {
    const u = line.replace(/(^|\s)#.*/, '').trim();
    if (u) urls.push(u);
  }
}
const extDir = resolve(flags.ext || 'web-extension');
const phone = flags.view === 'phone';
const VIEW = phone ? { width: 390, height: 844 } : { width: 1280, height: 800 };
const concurrency = Number(flags.concurrency || 3);
// Cloud containers ship one Chromium build that may not match this repo's
// Playwright version.
const CLOUD_CHROMIUM = '/opt/pw-browsers/chromium';
const executablePath = process.env.CHROMIUM_PATH || (existsSync(CLOUD_CHROMIUM) ? CLOUD_CHROMIUM : undefined);

const TILE = 16;          // px
const PIXEL_DELTA = 12;   // per channel, 0-255; below this is not visible
const TILE_PIXELS = 4;    // changed pixels that make a tile "changed"
const LOAD_MS = 5000;
const HOLD_MS = 3000;

type Region = { x: number; y: number; w: number; h: number; changes: number; seconds: number; travels: boolean };
type Finding = Region & { when: string; element: string; causes: string[] };
type Result = {
  url: string; view: string; status: 'ok' | 'incomplete' | 'blocked' | 'error'; note?: string;
  findings: Finding[]; failedHosts: string[];
  settled: number; // areas that changed while held still, then stopped
};

// Kept as a string: tsx injects a helper into nested functions that does not
// exist in the page.
const PAGE_JS = `(() => {
  if (window.__missed) return;
  const writes = new Map();
  const mo = new MutationObserver((list) => {
    for (const m of list) {
      const el = m.type === 'characterData' ? m.target.parentElement : m.target;
      if (!el || el.nodeType !== 1) continue;
      let w = writes.get(el);
      if (!w) writes.set(el, w = { n: 0, what: new Set() });
      w.n++; w.what.add(m.type === 'attributes' ? m.attributeName : m.type === 'childList' ? 'children' : 'text');
    }
  });
  const watch = (root) => mo.observe(root, { subtree: true, childList: true, attributes: true, characterData: true });
  const attach = Element.prototype.attachShadow;
  Element.prototype.attachShadow = function () { const r = attach.apply(this, arguments); watch(r); return r; };
  watch(document);
  // A focused search box blinks its text cursor. That is the browser, not the
  // page, and it would otherwise be the top finding on every search page.
  const noCaret = new CSSStyleSheet();
  noCaret.replaceSync('* { caret-color: transparent !important; }');
  document.adoptedStyleSheets = [...document.adoptedStyleSheets, noCaret];
  const up = (el) => el.parentElement || (el.getRootNode() && el.getRootNode().host) || null;
  const name = (el) => {
    const cls = String(el.getAttribute('class') || '').split(/\\s+/).filter(Boolean).slice(0, 3).map((c) => '.' + c).join('');
    return el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') + cls;
  };
  const short = (u) => String(u).slice(0, 140);
  const hits = (el, r) => { const b = el.getBoundingClientRect(); return b.width > 0 && b.height > 0 && b.left < r.x + r.w && b.right > r.x && b.top < r.y + r.h && b.bottom > r.y; };
  const area = (el) => { const b = el.getBoundingClientRect(); return b.width * b.height; };
  window.__missed = {
    reset() { writes.clear(); },
    at(r) {
      let el = document.elementFromPoint(r.x + r.w / 2, r.y + r.h / 2);
      while (el && el.shadowRoot) { const inner = el.shadowRoot.elementFromPoint(r.x + r.w / 2, r.y + r.h / 2); if (!inner || inner === el) break; el = inner; }
      return el;
    },
    explain(r) {
      const el = this.at(r);
      const causes = [];
      const animated = new Set();
      for (let n = el; n; n = up(n)) animated.add(n);
      const all = document.getAnimations().map((a) => ({ a, t: a.effect && a.effect.target }));
      for (const n of animated) for (const a of n.getAnimations()) if (!all.some((x) => x.a === a)) all.push({ a, t: n });
      for (const { a, t } of all) {
        if (a.playState !== 'running' || !t || !hits(t, r)) continue;
        causes.push('running ' + (a.effect.getComputedTiming().iterations === Infinity ? 'endless ' : '') + a.constructor.name + ' ' + (a.animationName || a.transitionProperty || '') + (a.effect.pseudoElement || '') + ' on ' + name(t));
      }
      const visual = new Set(document.elementsFromPoint(r.x + r.w / 2, r.y + r.h / 2));
      if (el) visual.add(el);
      for (const v of visual) {
        const tag = v.tagName.toLowerCase();
        if (tag === 'video' && !v.paused) causes.push('playing video ' + short(v.currentSrc));
        if (tag === 'canvas') causes.push('canvas ' + v.clientWidth + 'x' + v.clientHeight + ', Still state: ' + (v.getAttribute('data-still-canvas') || 'none'));
        if (tag === 'iframe') causes.push('iframe ' + short(v.src));
        if (tag === 'img') causes.push('image ' + short(v.currentSrc));
        const bg = getComputedStyle(v).backgroundImage;
        if (bg.includes('url(')) causes.push('background ' + short(bg));
      }
      [...writes].filter(([n, w]) => w.n >= 3 && n.isConnected && hits(n, r))
        .sort((a, b) => area(a[0]) - area(b[0])).slice(0, 3)
        .forEach(([n, w]) => causes.push('script changed ' + [...w.what].join('+') + ' ' + w.n + ' times on ' + name(n)));
      return { element: el ? name(el) : '(nothing there now)', causes: causes.slice(0, 6) };
    },
  };
})()`;

// Follows a moving area into iframes, where most ads live: seen from outside,
// all of them are just "an iframe".
async function explainIn(frame: Frame, r: { x: number; y: number; w: number; h: number }, depth = 0): Promise<{ element: string; causes: string[] }> {
  const why = await frame.evaluate(`window.__missed.explain(${JSON.stringify(r)})`) as { element: string; causes: string[] };
  if (depth >= 4) return why;
  const handle = (await frame.evaluateHandle(`window.__missed.at(${JSON.stringify(r)})`)).asElement() as ElementHandle<Element> | null;
  const child = await handle?.contentFrame();
  if (!handle || !child) return why;
  const box = await handle.evaluate((el) => { const b = el.getBoundingClientRect(); return { x: b.left + (el as HTMLElement).clientLeft, y: b.top + (el as HTMLElement).clientTop }; });
  try {
    const on = await child.evaluate(`document.documentElement.hasAttribute('data-still-on')`);
    const inner = await explainIn(child, { ...r, x: r.x - box.x, y: r.y - box.y }, depth + 1);
    return { element: `${why.element} > ${inner.element}`, causes: [`inside a frame where Still is ${on ? 'on' : 'NOT on'}: ${child.url().slice(0, 100) || '(no address)'}`, ...inner.causes] };
  } catch (e) {
    return { ...why, causes: [...why.causes, `could not look inside the frame: ${String((e as Error).message).split('\n')[0].slice(0, 100)}`] };
  }
}

type Shot = { t: number; data: string };

// Something that travels has moved on by the second look, so sharing a row or
// a column is enough for it.
const sameMotion = (a: Region, b: Region) => {
  const across = a.x < b.x + b.w && b.x < a.x + a.w, down = a.y < b.y + b.h && b.y < a.y + a.h;
  return a.travels && b.travels ? across || down : across && down;
};

// Two ways to qualify: a tile that keeps changing (a spinner), or a joined
// area that changes in many frames while no single tile does so for long (a
// progress bar growing, a banner sliding past).
async function movingRegions(shots: Shot[], minChanges: number, minSeconds: number, minTravelFrames: number): Promise<Region[]> {
  let prev: Buffer | null = null, W = 0, H = 0, cols = 0, rows = 0;
  let count = new Uint16Array(0), first = new Float64Array(0), last = new Float64Array(0);
  const frames: number[][] = []; // tile -> the frames it changed in
  for (const [n, s] of shots.entries()) {
    const { data, info } = await sharp(Buffer.from(s.data, 'base64')).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    if (!prev || info.width !== W || info.height !== H) {
      if (!count.length) {
        W = info.width; H = info.height; cols = Math.ceil(W / TILE); rows = Math.ceil(H / TILE);
        count = new Uint16Array(cols * rows); first = new Float64Array(cols * rows); last = new Float64Array(cols * rows);
        prev = data;
      }
      continue;
    }
    if (!prev.equals(data)) {
      const changed = new Uint16Array(cols * rows);
      for (let y = 0, i = 0; y < H; y++) for (let x = 0; x < W; x++, i += 3) {
        if (Math.abs(data[i] - prev[i]) > PIXEL_DELTA || Math.abs(data[i + 1] - prev[i + 1]) > PIXEL_DELTA || Math.abs(data[i + 2] - prev[i + 2]) > PIXEL_DELTA) {
          changed[((y / TILE) | 0) * cols + ((x / TILE) | 0)]++;
        }
      }
      for (let k = 0; k < changed.length; k++) if (changed[k] >= TILE_PIXELS) {
        if (!count[k]) first[k] = s.t;
        count[k]++; last[k] = s.t;
        (frames[k] ||= []).push(n);
      }
    }
    prev = data;
  }
  const out: Region[] = [];
  const join = (live: (k: number) => boolean, travels: boolean) => {
    const seen = new Set<number>();
    for (let k = 0; k < count.length; k++) {
      if (seen.has(k) || !live(k)) continue;
      let x0 = cols, y0 = rows, x1 = 0, y1 = 0, most = 0, t0 = Infinity, t1 = 0;
      const changedIn = new Set<number>();
      const stack = [k]; seen.add(k);
      while (stack.length) {
        const c = stack.pop()!, cx = c % cols, cy = (c / cols) | 0;
        x0 = Math.min(x0, cx); x1 = Math.max(x1, cx); y0 = Math.min(y0, cy); y1 = Math.max(y1, cy);
        most = Math.max(most, count[c]); t0 = Math.min(t0, first[c]); t1 = Math.max(t1, last[c]);
        for (const n of frames[c]) changedIn.add(n);
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
          const nx = cx + dx, ny = cy + dy, nk = ny * cols + nx;
          if (nx < 0 || ny < 0 || nx >= cols || ny >= rows || seen.has(nk) || !live(nk)) continue;
          seen.add(nk); stack.push(nk);
        }
      }
      if (travels && (changedIn.size < minTravelFrames || t1 - t0 < minSeconds)) continue;
      const region: Region = { x: x0 * TILE, y: y0 * TILE, w: (x1 - x0 + 1) * TILE, h: (y1 - y0 + 1) * TILE,
        changes: travels ? changedIn.size : most, seconds: Math.round((t1 - t0) * 10) / 10, travels };
      const inside = (r: Region) => r.x >= region.x && r.y >= region.y && r.x + r.w <= region.x + region.w && r.y + r.h <= region.y + region.h;
      if (!travels || !out.some(inside)) out.push(region);
    }
  };
  join((k) => count[k] >= minChanges && last[k] - first[k] >= minSeconds, false);
  join((k) => count[k] > 0, true);
  return out.sort((a, b) => b.w * b.h - a.w * a.h);
}

// Chromium sometimes starts without the extension when several launch at once.
const NOT_READY = 'Still did not start, so nothing was measured';
async function check(url: string, withStill = true, topOnly = false): Promise<Result> {
  const first = await visit(url, withStill, topOnly);
  return first.note === NOT_READY ? visit(url, withStill, topOnly) : first;
}

async function visit(url: string, withStill: boolean, topOnly: boolean): Promise<Result> {
  const res: Result = { url, view: phone ? 'phone' : 'desktop', status: 'ok', findings: [], failedHosts: [], settled: 0 };
  const profile = mkdtempSync(join(tmpdir(), 'still-missed-'));
  let context;
  try {
    context = await chromium.launchPersistentContext(profile, {
      headless: false, executablePath,
      args: ['--headless=new', '--mute-audio', ...(withStill ? [`--disable-extensions-except=${extDir}`, `--load-extension=${extDir}`] : [])],
      viewport: VIEW, deviceScaleFactor: 1, isMobile: phone, hasTouch: phone,
    });
    if (withStill && !context.serviceWorkers().length) {
      await context.waitForEvent('serviceworker', { timeout: 10000 }).catch(() => { throw new Error(NOT_READY); });
    }
    await context.addInitScript(PAGE_JS);
    const page = await context.newPage();
    const failed = new Set<string>();
    page.on('requestfailed', (r) => {
      if (!/ERR_ABORTED|ERR_BLOCKED_BY_CLIENT/.test(r.failure()?.errorText || '')) { try { failed.add(new URL(r.url()).host); } catch { /* not a URL */ } }
    });
    const cdp = await context.newCDPSession(page);
    let shots: Shot[] = [];
    cdp.on('Page.screencastFrame', (f: any) => {
      shots.push({ t: f.metadata.timestamp, data: f.data });
      cdp.send('Page.screencastFrameAck', { sessionId: f.sessionId }).catch(() => {});
    });
    const watch = async (ms: number) => {
      shots = [];
      await cdp.send('Page.startScreencast', { format: 'png', everyNthFrame: 1 });
      await page.waitForTimeout(ms);
      await cdp.send('Page.stopScreencast');
      return shots;
    };
    const record = async (when: string, regions: Region[]) => {
      for (const r of regions.slice(0, 8)) {
        const why = await explainIn(page.mainFrame(), r);
        res.findings.push({ ...r, when, ...why });
      }
    };

    const loading = watch(topOnly ? 2000 : LOAD_MS);
    const response = await page.goto(url, { waitUntil: 'commit', timeout: 30000 });
    const loadShots = await loading;
    await page.waitForLoadState('domcontentloaded', { timeout: 20000 });
    const code = response?.status() ?? 0;
    const title = await page.title();
    if (code >= 400 || /just a moment|access denied|attention required|are you a human|captcha/i.test(title)) {
      res.status = 'blocked'; res.note = `HTTP ${code}, title "${title.slice(0, 60)}"`;
      return res;
    }
    if (withStill) {
      const on = await page.evaluate(`document.documentElement.hasAttribute('data-still-on') && document.documentElement.getAttribute('data-still-mwp') === 'loaded'`);
      if (!on) throw new Error(NOT_READY);
    }
    // Content popping in is normal during a load, so ask for more repeats.
    await record('while loading', await movingRegions(loadShots, 8, 0.7, 25));
    const stops = [['at the top', 0], ['halfway down', 0.5], ['at the bottom', 1]] as const;
    for (const [when, at] of topOnly ? stops.slice(0, 1) : stops) {
      await page.evaluate(`window.scrollTo({ top: ${at} * (document.documentElement.scrollHeight - innerHeight), behavior: 'instant' })`);
      await page.waitForTimeout(1500);
      await page.evaluate('window.__missed.reset()');
      let regions = await movingRegions(await watch(HOLD_MS), 3, 1, 10);
      if (regions.length) {
        // An ad or picture arriving late also changes a few times, then stops.
        // Look again, and report only what is still moving in the same place.
        await page.waitForTimeout(2000);
        await page.evaluate('window.__missed.reset()');
        const again = await movingRegions(await watch(HOLD_MS), 3, 1, 10);
        const settled = regions.filter((a) => !again.some((b) => sameMotion(a, b)));
        regions = again.filter((b) => regions.some((a) => sameMotion(a, b)));
        res.settled += settled.length;
      }
      await record(when, regions);
    }
    res.failedHosts = [...failed].sort();
    if (failed.size) { res.status = 'incomplete'; res.note = `${failed.size} hosts did not load`; }
  } catch (e) {
    res.status = 'error'; res.note = String((e as Error).message).split('\n')[0].slice(0, 200);
  } finally {
    await context?.close().catch(() => {});
    rmSync(profile, { recursive: true, force: true });
  }
  return res;
}

function print(r: Result) {
  const head = r.status === 'error' || r.status === 'blocked' ? `NOT CHECKED (${r.status}: ${r.note})`
    : `${r.findings.length ? `${r.findings.length} moving area(s)` : 'no motion found'}${r.note ? ` (partial: ${r.note})` : ''}`;
  console.log(`\n${r.url} [${r.view}]: ${head}`);
  if (r.settled) console.log(`  (${r.settled} other area(s) changed at first, then stopped)`);
  for (const f of r.findings) {
    console.log(`  - ${f.when}: ${f.element}, ${f.w}x${f.h}px at ${f.x},${f.y}, changed ${f.changes} times over ${f.seconds}s`);
    for (const c of f.causes) console.log(`      ${c}`);
  }
}

async function pool<T, R>(items: T[], n: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = []; let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) { const k = i++; out[k] = await fn(items[k]); }
  }));
  return out;
}

// Proves the detector can see each kind of motion, and stays quiet on a page
// with none, before its "no motion found" is worth anything.
async function runSelfTest(): Promise<boolean> {
  const page = (body: string) => `<!doctype html><title>control</title><body style="margin:40px;height:2400px">${body}`;
  const pages: Record<string, string> = {
    '/static': page('<h1>Nothing moves here</h1>'),
    '/css-spinner': page('<style>@keyframes s{to{transform:rotate(1turn)}}#m{width:16px;height:16px;border:3px solid #ccc;border-top-color:#06c;border-radius:50%;animation:s 1s linear infinite}</style><div id="m"></div>'),
    '/script-spinner': page('<div id="m" style="width:16px;height:16px;border-radius:50%;border:3px solid #ccc;border-top-color:#06c"></div><script>let a=0;setInterval(()=>{m.style.transform="rotate("+(a+=20)+"deg)"},60)</script>'),
    '/gif': page('<img id="m" src="/animated.gif" width="60" height="60">'),
    // Over Still's 96px minimum: it deliberately leaves smaller canvases alone.
    '/canvas': page('<canvas id="m" width="160" height="160"></canvas><script>const c=m.getContext("2d");let a=0;(function f(){c.clearRect(0,0,160,160);c.fillRect((a+=2)%150,20,10,10);requestAnimationFrame(f)})()</script>'),
    '/sliding-bar': page('<div id="m" style="height:16px;width:0;background:#06c"></div><script>let a=0;(function f(){m.style.width=(a+=2)%900+"px";requestAnimationFrame(f)})()</script>'),
    '/frame': page('<iframe src="/script-spinner" width="300" height="200"></iframe>'),
  };
  // Made here because the repo's animated.gif plays once and stops.
  const frames = Buffer.concat([0, 255].map((v) => Buffer.alloc(20 * 20 * 3, v)));
  const loopingGif = await sharp(frames, { raw: { width: 20, height: 40, channels: 3, pageHeight: 20 } } as any).gif({ loop: 0, delay: [150, 150] }).toBuffer();
  const server = createServer((req, res) => {
    if (req.url === '/animated.gif') { res.setHeader('content-type', 'image/gif'); res.end(loopingGif); return; }
    const body = pages[req.url || ''];
    res.statusCode = body ? 200 : 404; res.setHeader('content-type', 'text/html'); res.end(body || '');
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  const base = `http://127.0.0.1:${(server.address() as any).port}`;
  let pass = true;
  const runs = Object.keys(pages).flatMap((path) => [{ path, withStill: false }, { path, withStill: true }]);
  await pool(runs, concurrency, async ({ path, withStill }) => {
    const r = await check(base + path, withStill, true);
    const want = path !== '/static' && !withStill;
    const moving = r.findings.some((f) => f.when === 'at the top');
    const ok = r.status === 'ok' && want === moving;
    if (!ok) pass = false;
    console.log(`${ok ? 'pass' : 'FAIL'}  ${path} ${withStill ? 'with Still' : 'without Still'}: expected ${want ? 'motion' : 'no motion'}, saw ${moving ? 'motion' : 'none'}${r.note ? ` (${r.note})` : ''}`);
  });
  server.close();
  return pass;
}

if (selfTest) {
  const ok = await runSelfTest();
  console.log(ok ? 'self-test passed' : 'self-test FAILED');
  process.exit(ok ? 0 : 1);
}
if (!urls.length) { console.error('give one or more URLs, --sites <file>, or --self-test'); process.exit(1); }
const results = await pool(urls, concurrency, async (u) => { const r = await check(u); print(r); return r; });
const checked = results.filter((r) => r.status === 'ok' || r.status === 'incomplete');
console.log(`\nChecked ${checked.length} of ${results.length} pages; ${checked.filter((r) => r.findings.length).length} still have motion.`);
if (flags.out) writeFileSync(flags.out, JSON.stringify(results, null, 1));
process.exit(checked.length ? 0 : 1);
