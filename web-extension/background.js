/* Still — background service worker

   Four responsibilities:
   1. State management (toggle, allowlist, badge)
   2. webRequest header interception (Chrome/Firefox only) —
      detect image/gif Content-Type on extensionless URLs and
      redirect to a 1x1 transparent PNG before the animated
      bytes reach the renderer. Also notifies the content script
      so it knows the URL was animated.
   3. GIF blocking at the network (Chrome 128+), and the first-frame
      pictures that content scripts show in their place.
   4. Settings sync — mirror the toggle and allowlist to storage.sync.
      storage.local stays the copy that everything else reads. */

const api = typeof browser !== 'undefined' ? browser : chrome;

// Track frozen image counts per tab
const frozenCounts = new Map();

// 1x1 transparent PNG as a data URI — used as redirect target
const TRANSPARENT_PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVQI12NgAAIABQABNjN9GQAAAAlwSFlzAAAWJQAAFiUBSVIk8AAAAA0lEQVQI12P4z8BQDwAEgAF/QualzQAAAABJRU5ErkJggg==';

// --- Helpers: handle both Promise (Safari) and callback (Chrome) APIs ---

function storageGet(keys) {
  return new Promise((resolve) => {
    try {
      const result = api.storage.local.get(keys, (r) => resolve(r));
      if (result && typeof result.then === 'function') {
        result.then(resolve);
      }
    } catch (e) {
      resolve({});
    }
  });
}

function storageSet(data) {
  return new Promise((resolve) => {
    try {
      const result = api.storage.local.set(data, () => resolve());
      if (result && typeof result.then === 'function') {
        result.then(resolve);
      }
    } catch (e) {
      resolve();
    }
  });
}

function safeSendMessage(tabId, msg) {
  try {
    const result = api.tabs.sendMessage(tabId, msg);
    if (result && typeof result.then === 'function') {
      result.catch(() => {});
    }
  } catch (e) {}
}

// --- Settings sync ---
// Each allowed site is its own storage.sync key ("allow:<host>"), so sites
// allowed in two profiles at once both survive, and no single item can reach
// the 8KB limit. Content scripts keep reading storage.local, which answers
// faster and works when sync is off.
//
// Two bookkeeping keys live in storage.local:
//   syncedHosts   the allowlist as of the last successful sync. Comparing both
//                 sides against it tells "added here" from "removed there".
//   enabledDirty  the user flipped the toggle here and it isn't pushed yet.
//
// Open tabs are not told about a change that arrives from another profile: it
// applies on their next load, so motion never starts on a page being read.

const SYNC_HOST_PREFIX = 'allow:';

// Resolves to null when the call failed. Failure must stay distinguishable
// from "empty", which would read as every site having been removed.
function syncCall(method, arg) {
  return new Promise((resolve) => {
    try {
      const result = api.storage.sync[method](arg, (r) => {
        resolve(api.runtime.lastError ? null : (r || {}));
      });
      if (result && typeof result.then === 'function') {
        result.then((r) => resolve(r || {}), () => resolve(null));
      }
    } catch (e) {
      resolve(null);
    }
  });
}

// Settings updates are read-modify-write, so run them one at a time.
let settingsQueue = Promise.resolve();
function queueSettings(task) {
  const run = settingsQueue.then(task);
  settingsQueue = run.catch(() => {});
  return run;
}

async function reconcileSync() {
  const remote = await syncCall('get', null);
  if (!remote) return;
  const local = await storageGet(['enabled', 'allowlist', 'syncedHosts', 'enabledDirty']);

  const here = new Set(local.allowlist || []);
  const base = new Set(local.syncedHosts || []);
  const there = new Set(Object.keys(remote)
    .filter((k) => k.startsWith(SYNC_HOST_PREFIX))
    .map((k) => k.slice(SYNC_HOST_PREFIX.length)));

  const addedHere = [...here].filter((h) => !base.has(h) && !there.has(h));
  const removedHere = [...base].filter((h) => !here.has(h) && there.has(h));
  const addedThere = [...there].filter((h) => !base.has(h) && !here.has(h));
  const removedThere = [...base].filter((h) => !there.has(h) && here.has(h));

  const update = {};
  if (addedThere.length || removedThere.length) {
    addedThere.forEach((h) => here.add(h));
    removedThere.forEach((h) => here.delete(h));
    update.allowlist = [...here];
  }

  // A profile's existing on/off state is only pushed once the user flips it,
  // so installing this version can't switch Still off in other profiles.
  const enabled = local.enabled !== false;
  if (local.enabledDirty) {
    if (remote.enabled === enabled || await syncCall('set', { enabled })) {
      update.enabledDirty = false;
    }
  } else if (typeof remote.enabled === 'boolean' && remote.enabled !== enabled) {
    update.enabled = remote.enabled;
  }

  // Record only what sync accepted; anything it refused is retried next time.
  if (addedHere.length) {
    const items = {};
    addedHere.forEach((h) => { items[SYNC_HOST_PREFIX + h] = true; });
    if (await syncCall('set', items)) addedHere.forEach((h) => there.add(h));
  }
  if (removedHere.length &&
      await syncCall('remove', removedHere.map((h) => SYNC_HOST_PREFIX + h))) {
    removedHere.forEach((h) => there.delete(h));
  }
  if (there.size !== base.size || [...there].some((h) => !base.has(h))) {
    update.syncedHosts = [...there];
  }

  if (Object.keys(update).length) await storageSet(update);
}

const syncSettings = () => queueSettings(reconcileSync);

if (api.storage.onChanged) {
  api.storage.onChanged.addListener((changes, area) => {
    if (area === 'sync') syncSettings();
    if (area === 'local' && (changes.enabled || changes.allowlist)) syncGifRule();
  });
}
if (api.runtime.onStartup) api.runtime.onStartup.addListener(syncSettings);

// --- Initialize default state ---
api.runtime.onInstalled.addListener(() => {
  queueSettings(async () => {
    const result = await storageGet(['enabled', 'allowlist']);
    const defaults = {};
    if (result.enabled === undefined) defaults.enabled = true;
    if (!result.allowlist) defaults.allowlist = [];
    if (Object.keys(defaults).length) await storageSet(defaults);
    await reconcileSync();
  });
});

// --- GIF blocking at the network (Chrome 128+) ---
// Finding GIFs by scanning the page always misses some: ::before images, odd
// elements, addresses without ".gif". This rule goes by the response's content
// type instead, so no GIF reaches the page, wherever it is used. Each one is
// swapped for icons/blocked-gif.png, a transparent 8x6 picture. The unusual
// size is how content.js recognises a blocked <img> (BLOCKED_GIF_W/H there);
// it then asks for the first frame ('gifStill') and shows that.
//
// GIFs under 70 bytes pass: those are 1x1 spacers and tracking pixels, which
// pages measure and which have no room for a visible animation.
//
// It is a dynamic rule, not a bundled ruleset, because it must leave allowed
// sites alone. excludedInitiatorDomains also covers subdomains of an allowed
// site, where content.js, which matches the exact host, still does its work.
//
// Only Chrome 128+ has the responseHeaders condition. The version is checked
// rather than tried: an engine that ignored the unknown condition would
// swap out every image on the web.
const GIF_RULE_ID = 1;
const BLOCKED_GIF_PATH = '/icons/blocked-gif.png';
const GIF_RULE_SUPPORTED = (() => {
  try {
    const m = /Chrome\/(\d+)/.exec(navigator.userAgent);
    return !!m && Number(m[1]) >= 128 && !!api.declarativeNetRequest.updateDynamicRules;
  } catch (e) { return false; }
})();
let gifRuleActive = false;
let gifRuleQueue = Promise.resolve();

function syncGifRule() {
  if (!GIF_RULE_SUPPORTED) return gifRuleQueue;
  gifRuleQueue = gifRuleQueue.then(async () => {
    const { enabled, allowlist } = await storageGet(['enabled', 'allowlist']);
    const addRules = [];
    if (enabled !== false) {
      const condition = {
        resourceTypes: ['image', 'object'],
        responseHeaders: [{ header: 'content-type', values: ['image/gif*'] }],
        excludedResponseHeaders: [{ header: 'content-length', values: ['?', '1?', '2?', '3?', '4?', '5?', '6?'] }],
      };
      // One malformed entry would make Chrome refuse the whole rule.
      const allowed = (allowlist || []).filter((h) => /^[a-z0-9_-]+(\.[a-z0-9_-]+)*$/.test(h));
      if (allowed.length) condition.excludedInitiatorDomains = allowed;
      addRules.push({
        id: GIF_RULE_ID, priority: 1, condition,
        action: { type: 'redirect', redirect: { extensionPath: BLOCKED_GIF_PATH } },
      });
    }
    await api.declarativeNetRequest.updateDynamicRules({ removeRuleIds: [GIF_RULE_ID], addRules });
    gifRuleActive = addRules.length > 0;
  }).catch(() => { gifRuleActive = false; }); // content.js still blocks what it finds
  return gifRuleQueue;
}
syncGifRule();

// Tell the page which GIFs were swapped out: a CSS background gives content.js
// no load event and no size to recognise it by.
if (GIF_RULE_SUPPORTED && api.webRequest && api.webRequest.onBeforeRedirect) {
  api.webRequest.onBeforeRedirect.addListener((details) => {
    if (details.tabId < 0 || !details.redirectUrl.endsWith(BLOCKED_GIF_PATH)) return;
    try {
      const sent = api.tabs.sendMessage(details.tabId,
        { type: 'gifBlocked', url: details.url }, { frameId: details.frameId });
      if (sent && typeof sent.catch === 'function') sent.catch(() => {});
    } catch (e) {}
  }, { urls: ['<all_urls>'], types: ['image'] });
}

// First frame of a GIF as a still picture. Resolves to
//   { ok: true, gif: true, src: <data: URL>, animated }
//   { ok: true, gif: false }   the address doesn't hold a GIF
//   { ok: false }              couldn't be fetched or decoded
const STILL_MAX_BYTES = 8 * 1024 * 1024;
const STILL_CACHE_MAX = 60;
const stillCache = new Map(); // url -> Promise

// The picture ends up in the page, where the page's own scripts can read it.
// A public site must not be able to use that to look at devices on the user's
// network, so those are only fetched for pages on the same host.
function isPrivateHost(host) {
  return !host.includes('.') || host.startsWith('[') || /\.(local|internal|lan|home|arpa)\.?$/i.test(host) ||
    /^(0|10|127|169\.254|192\.168|172\.(1[6-9]|2\d|3[01])|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7]))\./.test(host);
}
function mayFetchFor(url, sender) {
  const host = new URL(url).hostname;
  if (!isPrivateHost(host)) return true;
  try { return new URL(sender.origin || sender.url).hostname === host; } catch (e) { return false; }
}

async function readUpTo(res, max) {
  const reader = res.body.getReader();
  const chunks = [];
  for (let total = 0; total < max;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.length;
  }
  reader.cancel().catch(() => {});
  return new Uint8Array(await new Blob(chunks).arrayBuffer());
}

// Each frame that carries timing starts with a graphic control extension.
function gifFrameCount(bytes) {
  let n = 0;
  for (let i = 0; i < bytes.length - 2 && n < 2; i++) {
    if (bytes[i] === 0x21 && bytes[i + 1] === 0xF9 && bytes[i + 2] === 0x04) n++;
  }
  return n;
}

async function makeStill(url, sender) {
  const res = await fetch(url, { credentials: 'omit' });
  if (!res.ok || !mayFetchFor(res.url || url, sender)) return { ok: false };
  // The network rule goes by content type, so this does too. Checked before
  // reading: content.js also asks about pictures that turn out to be photos.
  if (!/^\s*image\/gif/i.test(res.headers.get('content-type') || '')) {
    if (res.body) res.body.cancel().catch(() => {});
    return { ok: true, gif: false };
  }
  const bytes = await readUpTo(res, STILL_MAX_BYTES);
  if (String.fromCharCode(...bytes.subarray(0, 3)) !== 'GIF') return { ok: true, gif: false };
  const frame = await createImageBitmap(new Blob([bytes], { type: 'image/gif' }));
  const canvas = new OffscreenCanvas(frame.width, frame.height);
  canvas.getContext('2d').drawImage(frame, 0, 0);
  const png = new Uint8Array(await (await canvas.convertToBlob({ type: 'image/png' })).arrayBuffer());
  let bin = '';
  for (let i = 0; i < png.length; i += 0x8000) bin += String.fromCharCode(...png.subarray(i, i + 0x8000));
  return { ok: true, gif: true, animated: gifFrameCount(bytes) > 1, src: 'data:image/png;base64,' + btoa(bin) };
}

function gifStill(url, sender) {
  if (typeof url !== 'string' || !/^https?:\/\//i.test(url) || !mayFetchFor(url, sender)) {
    return Promise.resolve({ ok: false });
  }
  let p = stillCache.get(url);
  if (!p) {
    p = makeStill(url, sender).catch(() => ({ ok: false }));
    stillCache.set(url, p);
    p.then((r) => { if (!r.ok) stillCache.delete(url); });
    if (stillCache.size > STILL_CACHE_MAX) stillCache.delete(stillCache.keys().next().value);
  }
  return p;
}

// --- webRequest: intercept Content-Type headers (Chrome/Firefox) ---
// Safari MV3 does not support webRequest, so this is a progressive
// enhancement. The content script's HEAD-request probing is the
// fallback for Safari.

function setupWebRequestInterceptor() {
  // Check if webRequest API is available (not on Safari)
  if (!api.webRequest || !api.webRequest.onHeadersReceived) return;

  const handler = (details) => {
    // Already swapped out by the network rule
    if (gifRuleActive) return;

    // Only intercept image sub-resource requests
    if (details.type !== 'image') return;

    // Check if the response has an animated image Content-Type
    const contentType = details.responseHeaders?.find(
      (h) => h.name.toLowerCase() === 'content-type'
    );
    if (!contentType) return;

    const ct = contentType.value.toLowerCase();
    // ONLY image/gif is definitively animated from headers alone. WebP/APNG
    // content-types are usually static: CDNs serve .jpg URLs as image/webp
    // via content negotiation (nytimes' `auto=webp` flagged EVERY photo on
    // the site and replaced it with the placeholder — user report
    // 2026-07-01, the day the webRequest permission first activated this
    // handler). Animated-or-not for webp/apng needs byte inspection, which
    // the content script's probe paths (D/E) already perform.
    if (!ct.includes('image/gif')) return;

    // Skip if URL already has a known animated extension (content script handles those)
    const ANIMATED_EXT_RE = /\.(gif|webp|apng)(\?|$)/i;
    if (ANIMATED_EXT_RE.test(details.url)) return;

    const tabId = details.tabId;

    // Notify the content script about this animated URL so it can
    // replace immediately instead of waiting for the HEAD-request probe
    if (tabId > 0) {
      safeSendMessage(tabId, { type: 'animatedURL', url: details.url });
    }

    // On Firefox (MV3 supports blocking webRequest), redirect to
    // transparent PNG to prevent animated bytes from rendering.
    // On Chrome MV3 this return value is silently ignored — the
    // content script's preemptive-hide + replace handles it instead.
    return { redirectUrl: TRANSPARENT_PNG };
  };

  const filter = { urls: ['<all_urls>'], types: ['image'] };

  // Chrome MV3 requires 'extraHeaders' opt-in to read response headers.
  // Firefox/Safari don't recognize it. Try with extraHeaders first, fall back without.
  try {
    api.webRequest.onHeadersReceived.addListener(
      handler, filter, ['responseHeaders', 'extraHeaders']
    );
  } catch (e) {
    api.webRequest.onHeadersReceived.addListener(
      handler, filter, ['responseHeaders']
    );
  }
}

// Only set up if the API exists
setupWebRequestInterceptor();

// --- Message handling ---
api.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === 'imageFrozen') {
    const tabId = sender.tab?.id;
    if (tabId) {
      const count = (frozenCounts.get(tabId) || 0) + 1;
      frozenCounts.set(tabId, count);
      updateBadge(tabId, count);
    }
    return;
  }

  if (msg.type === 'headProbe') {
    // Cross-origin HEAD probe on behalf of a content script.
    // Content-script `fetch` is bound by page CORS, so HEAD requests against
    // CDN-hosted images (e.g. media.newyorker.com/.../undefined animated GIFs
    // delivered without Access-Control-Allow-Origin) reject with TypeError —
    // and Path E ends up marking the image static, leaking the animation.
    // The service worker fetches in the extension's own origin context with
    // the manifest's host_permissions, so it can read response headers for
    // any URL we're authorized for.
    //
    // Defense-in-depth: only allow http(s). A malicious page setting
    // `<img src="javascript:...">` or `<img src="file://...">` would
    // otherwise hand us a privileged fetch we have no business making.
    if (typeof msg.url !== 'string' || !/^https?:\/\//i.test(msg.url)) {
      sendResponse({ ok: false, error: 'invalid url' });
      return true;
    }
    fetch(msg.url, { method: 'HEAD', credentials: 'omit' })
      .then((res) => sendResponse({
        ok: res.ok,
        status: res.status,
        contentType: res.headers.get('content-type') || '',
      }))
      .catch((e) => sendResponse({ ok: false, error: String(e) }));
    return true; // async response
  }

  if (msg.type === 'gifStill') {
    gifStill(msg.url, sender).then(sendResponse);
    return true; // async response
  }

  if (msg.type === 'byteProbe') {
    // Cross-origin Range fetch on behalf of a content script — the byte-level
    // sibling of headProbe, for CDNs whose animated WebP/APNG can only be
    // classified by inspecting the file prefix (i.ytimg.com an_webp hover
    // thumbnails are the canonical case: no Access-Control-Allow-Origin, so
    // the content script's own Range fetch rejects and the animation leaked
    // as "static"). Returns the first 4KB as a plain array — Uint8Array does
    // not survive extension messaging.
    if (typeof msg.url !== 'string' || !/^https?:\/\//i.test(msg.url)) {
      sendResponse({ ok: false, error: 'invalid url' });
      return true;
    }
    fetch(msg.url, { credentials: 'omit', headers: { 'Range': 'bytes=0-4095' } })
      .then(async (res) => {
        if (!res.ok) {
          sendResponse({ ok: false, status: res.status });
          return;
        }
        // Cap the read at 4KB ourselves — servers that ignore Range would
        // otherwise stream the whole file into the worker.
        let bytes;
        if (res.body && res.body.getReader) {
          const reader = res.body.getReader();
          const chunks = [];
          let total = 0;
          while (total < 4096) {
            const { done, value } = await reader.read();
            if (done) break;
            chunks.push(value);
            total += value.length;
          }
          try { reader.cancel(); } catch (e) {}
          bytes = new Uint8Array(Math.min(total, 4096));
          let off = 0;
          for (const c of chunks) {
            const n = Math.min(c.length, bytes.length - off);
            bytes.set(c.subarray(0, n), off);
            off += n;
            if (off >= bytes.length) break;
          }
        } else {
          bytes = new Uint8Array(await res.arrayBuffer()).slice(0, 4096);
        }
        sendResponse({ ok: true, bytes: Array.from(bytes) });
      })
      .catch((e) => sendResponse({ ok: false, error: String(e) }));
    return true; // async response
  }

  if (msg.type === 'getState') {
    storageGet(['enabled', 'allowlist']).then((result) => {
      const host = msg.host || '';
      const allowlist = result.allowlist || [];
      sendResponse({
        enabled: result.enabled !== false,
        siteAllowed: allowlist.includes(host),
        frozenCount: frozenCounts.get(msg.tabId) || 0
      });
    });
    return true;
  }

  if (msg.type === 'toggleSite') {
    queueSettings(async () => {
      const result = await storageGet(['allowlist']);
      const allowlist = result.allowlist || [];
      const idx = allowlist.indexOf(msg.host);
      if (idx === -1) {
        allowlist.push(msg.host);
      } else {
        allowlist.splice(idx, 1);
      }
      await storageSet({ allowlist });
      notifyContentScript(msg.tabId);
      sendResponse({ allowlist });
    });
    syncSettings();
    return true;
  }

  if (msg.type === 'toggleEnabled') {
    queueSettings(async () => {
      const result = await storageGet(['enabled']);
      const newState = !(result.enabled !== false);
      await storageSet({ enabled: newState, enabledDirty: true });
      notifyContentScript(msg.tabId);
      sendResponse({ enabled: newState });
    });
    syncSettings();
    return true;
  }
});

function notifyContentScript(tabId) {
  if (tabId) {
    safeSendMessage(tabId, { type: 'stateChanged' });
  }
}

function updateBadge(tabId, count) {
  const text = count > 0 ? String(count) : '';
  if (api.action) {
    try {
      api.action.setBadgeText({ text, tabId });
      api.action.setBadgeBackgroundColor({ color: '#4A90D9', tabId });
    } catch (e) {}
  }
}

// Reset count on navigation
api.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status === 'loading') {
    frozenCounts.delete(tabId);
    updateBadge(tabId, 0);
  }
});

api.tabs.onRemoved.addListener((tabId) => {
  frozenCounts.delete(tabId);
});
