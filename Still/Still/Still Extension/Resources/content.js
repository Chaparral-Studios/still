/* Still — content script
   Blocks animated images, replacing them with a static placeholder.

   Strategy:
   1. CSS pre-hide at document_start for URLs that look animated (.gif/.webp/
      .apng in src, srcset, or <picture> sources) — nothing paints unverified
   2. .gif — always animated; replaced with a static placeholder
   3. .webp/.apng — fetched partially to check for animation markers before replacing
   4. .png/.svg/.avif — usually static, but all three CAN animate; probed
      fail-open (visible while checking, replaced if animation is found)
   5. Extensionless URLs — HEAD request to check content-type
   6. lockImage() overrides img.src setter to prevent page JS from swapping back
   7. Cancels CSS animations
   Note: the bundled gif/webp/apng declarativeNetRequest rulesets ship DISABLED — the
   redirect-to-frozen.svg broke spacer detection (naturalWidth becomes the
   SVG's dimensions). In Chrome 128+ a dynamic rule in background.js blocks GIFs
   by content type (see "GIFs blocked at the network"); elsewhere it is CSS
   pre-hide + JS replacement, here.
   Videos: paused until user-initiated playback (see pauseVideos); gstatic AR
   preview videos are blocked outright (network rule + play() neutering). */

(function () {
  'use strict';

  const GIF_EXT_RE = /\.gif(\?|$)/i;
  const MAYBE_ANIMATED_EXT_RE = /\.(webp|apng)(\?|$)/i;
  const DATA_GIF_RE = /^data:image\/gif[;,]/i;
  const STATIC_EXT_RE = /\.(jpe?g|bmp|ico)(\?|$)/i;
  // Usually static, but each CAN animate: APNG is almost always served with a
  // plain `.png` extension (`.apng` is rare in the wild), SVG-in-<img> can run
  // SMIL/CSS animations, and animated AVIF (image sequences) exists. These are
  // far too common to hide while checking — probed fail-open instead (Path B2).
  const OPEN_PROBE_EXT_RE = /\.(png|svg|avif)(\?|$)/i;
  let enabled = true;
  let siteAllowed = false;

  // Inline SVG placeholder — pause icon on light gray background
  const PLACEHOLDER = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'%3E%3Crect width='100' height='100' fill='%23e8e8e8' rx='4'/%3E%3Crect x='35' y='25' width='8' height='50' fill='%23bbb' rx='2'/%3E%3Crect x='57' y='25' width='8' height='50' fill='%23bbb' rx='2'/%3E%3C/svg%3E";

  const replacedURLs = new Set();
  const flaggedAnimatedURLs = new Set();

  // Selectors under which the stylesheet below pre-hides an <img>.
  // The ` i` flag matters: attribute selectors are case-sensitive by default,
  // and a cached `foo.GIF` could paint-and-animate in the window between
  // parse and our first JS scan. The srcset selectors are substring matches
  // (can false-positive on e.g. `gift-card.jpg`), which is safe: a hidden
  // static image is unhidden by processImage; a visible animated one is not
  // recoverable.
  const HIDE_IMG_SELECTOR = [
    'img[src$=".gif" i]', 'img[src*=".gif?" i]',
    'img[src$=".webp" i]', 'img[src*=".webp?" i]',
    'img[src$=".apng" i]', 'img[src*=".apng?" i]',
    'img[srcset*=".gif" i]', 'img[srcset*=".webp" i]', 'img[srcset*=".apng" i]',
    'img[src^="data:image/gif" i]'
  ].join(',\n');
  // <picture> can source the animated URL from a <source> sibling while the
  // <img> itself carries no hint. :has() is Safari 15.4+ / Chrome 105+; kept
  // as a separate rule so engines without :has() drop only this rule, not
  // the block above.
  const HIDE_PICTURE_SELECTOR = [
    'picture:has(source[srcset*=".gif" i]) img',
    'picture:has(source[srcset*=".webp" i]) img',
    'picture:has(source[srcset*=".apng" i]) img'
  ].join(',\n');

  // Whether our stylesheet is (potentially) pre-hiding this img. Used to
  // decide if a verified-static image needs the explicit data-still="static"
  // unhide. We deliberately do NOT blanket-mark every static image: the
  // `visibility: visible !important` rule would override visibility states
  // the page manages itself (carousel off-slides, dropdown thumbnails).
  function matchesHide(img) {
    if (!img.matches) return false;
    try { if (img.matches(HIDE_IMG_SELECTOR)) return true; } catch (e) {}
    try { return img.matches(HIDE_PICTURE_SELECTOR); } catch (e) { return false; }
  }

  // <video> posters that are GIFs (see stillPoster). One rule string, shared
  // by the document sheet and the shadow-root sheet.
  const POSTER_GIF_RULE = 'video[poster*=".gif" i] { visibility: hidden !important; }';
  const POSTER_GIF_RE = /\.gif(?:[?#]|$)/i;

  // --- CSS: hide potentially-animated images while checking; stabilize replaced images;
  //         kill all transitions to prevent smooth/subliminal motion ---
  const style = document.createElement('style');
  style.id = '__still-hide';
  style.textContent = [
    // Kill all CSS transitions so style changes are instant (prevents smooth
    // crossfades, carousel glides, etc.).
    '*, *::before, *::after { transition-duration: 0s !important; }',
    // Smooth scrolling is animation too: a Google SERP image carousel glides
    // its strip sideways to reveal the next set (user report 2026-08-17), and
    // "back to top" buttons sweep the whole page. Forcing `auto` makes every
    // scroll jump straight to its destination. This covers CSS-declared smooth
    // scroll; JS `scrollTo({behavior:'smooth'})` overrides CSS per spec and is
    // neutralized separately in main-world-patch.js.
    '*, *::before, *::after { scroll-behavior: auto !important; }',
    // Specificity-armored copy of the same kill. When a site declares its own
    // `transition: ... !important` (urop.mit.edu's Max Mega Menu:
    // `#mega-menu-wrap… a.mega-menu-link { transition: 100ms all !important }`),
    // both declarations are author-origin !important and the cascade
    // tie-breaks on SPECIFICITY — the universal `*` rule (0,0,0) loses to any
    // real selector, so nav links still glide on hover. Each `:not(#…)`
    // matches every element while adding ID-level specificity; six of them
    // (6,0,0) beat any realistic site selector. Kept as a separate rule from
    // the plain one above so a parser that chokes on it drops only the armor.
    ':not(#-still-):not(#-still-):not(#-still-):not(#-still-):not(#-still-):not(#-still-),' +
    ':not(#-still-):not(#-still-):not(#-still-):not(#-still-):not(#-still-):not(#-still-)::before,' +
    ':not(#-still-):not(#-still-):not(#-still-):not(#-still-):not(#-still-):not(#-still-)::after' +
    ' { transition-duration: 0s !important; scroll-behavior: auto !important; }',
    // Kill animations ONLY on html/body (covers WordPress body fade-in reveal
    // pattern that hid the whole page on nplusonemag.com). JS cancelAnimations
    // handles other page-level animations via updateTiming+finish.
    'html, body {',
    '  animation-duration: 0s !important;',
    '  animation-delay: 0s !important;',
    '  animation-fill-mode: forwards !important;',
    '}',
    // SVG path d-attribute mutation reveal animations (D3-style charts like
    // Fidelity's Goals pie chart) get hidden during their active period and
    // revealed only once `d` has stabilized — see observeMutations for the
    // settle-tracking logic. This CSS rule is the hide mechanism for light-DOM
    // SVG only; document CSS can't pierce shadow roots, so main-world-patch.js
    // inline-hides settling elements inside shadow DOM (ADP's Stencil-wrapped
    // Highcharts pie is the canonical case).
    'svg [data-still-svg-settling] {',
    '  visibility: hidden !important;',
    '}',
    // Hide .gif/.webp/.apng while we check — visibility:hidden preserves layout (no shift)
    HIDE_IMG_SELECTOR,
    '{ visibility: hidden !important; }',
    HIDE_PICTURE_SELECTOR,
    '{ visibility: hidden !important; }',
    'img[data-still="replacing"] { visibility: hidden !important; }',
    // Once confirmed static, unhide (set by JS via data-still="static")
    'img[data-still="static"] { visibility: visible !important; }',
    // Keep replaced images visually stable even if page JS briefly changes src
    'img[data-still="replaced"] {',
    '  visibility: visible !important;',
    "  background: #e8e8e8 url(\"" + PLACEHOLDER + "\") center/contain no-repeat !important;",
    '  object-position: -9999px -9999px !important;',
    '}',
    // Inline video previews used as image substitutes (Google Shopping AR
    // spin previews, e.g. `gstatic.com/search-ar-dev/...`). display:none
    // (not visibility:hidden) — Google's product cards position the video
    // absolutely over the static poster <img>, so removing it from layout
    // doesn't shift anything. visibility:hidden was leaking visible motion
    // (user report 2026-05-09) — likely because the video element kept a
    // composited layer that decoded frames even while "invisible". Pairs
    // with blockVideoPreview() which pauses and neuters .play() so JS-
    // driven hover/intersection handlers can't restart playback.
    'video[data-still-video="blocked"] {',
    '  display: none !important;',
    '}',
    // A video's poster can itself be an animated GIF (Reddit's player:
    // poster="media.redd.it/….gif" on a paused <video>), and a GIF poster
    // animates even while the video is paused. Hidden until stillPoster()
    // moves the GIF out of `poster`, after which this no longer matches.
    POSTER_GIF_RULE
  ].join('\n');
  (document.head || document.documentElement).appendChild(style);

  // --- Shadow roots ---
  // A document stylesheet stops at every shadow boundary, so the transition
  // kill above never reached web-component UI, and document.getAnimations()
  // plus the document-level animationstart listener don't see CSS keyframes
  // running inside shadow trees either (measured 2026-09-12, gap-probe.mts:
  // both channels ran untouched). Coverage per root: adopt a shared
  // stylesheet with the motion-kill subset of the rules above (only that
  // subset — the image pre-hide rules would hide shadow-tree images that
  // processImage never visits), listen for animationstart on the root, and
  // include the root in cancelAnimations' timed passes.
  //
  // Two writers, by reach: main-world-patch.js covers every root at
  // attachShadow() time (open or closed) and reads the CSS from the template
  // element published below; this world covers OPEN roots it finds during
  // scans — declarative (parser-created) roots never go through
  // attachShadow, and this path also stands in when a CSP drops the main
  // world. Each checks the marker rule first so a root is never covered
  // twice. Closed declarative roots are reachable by neither; accepted.
  const SHADOW_CSS = [
    '#-still-shadow-marker { --still: 1; }',
    '*, *::before, *::after { transition-duration: 0s !important; scroll-behavior: auto !important; }',
    ':not(#-still-):not(#-still-):not(#-still-):not(#-still-):not(#-still-):not(#-still-),' +
    ':not(#-still-):not(#-still-):not(#-still-):not(#-still-):not(#-still-):not(#-still-)::before,' +
    ':not(#-still-):not(#-still-):not(#-still-):not(#-still-):not(#-still-):not(#-still-)::after' +
    ' { transition-duration: 0s !important; scroll-behavior: auto !important; }',
    'svg [data-still-svg-settling] { visibility: hidden !important; }',
    'video[data-still-video="blocked"] { display: none !important; }',
    POSTER_GIF_RULE
  ].join('\n');
  // Template for the main world to read: media="not all" keeps it inert in
  // the document (the document already carries these rules).
  const shadowTemplate = document.createElement('style');
  shadowTemplate.id = '__still-shadow-css';
  shadowTemplate.media = 'not all';
  shadowTemplate.textContent = SHADOW_CSS;
  (document.head || document.documentElement).appendChild(shadowTemplate);

  let shadowSheet = null;
  const coveredRoots = []; // WeakRefs: no strong element Set (the canvas SPA-leak lesson)
  function shadowRootCovered(root) {
    try {
      for (const sh of root.adoptedStyleSheets || []) {
        try { if (sh.cssRules[0] && sh.cssRules[0].selectorText === '#-still-shadow-marker') return true; } catch (e) {}
      }
      return !!root.querySelector(':scope > style[data-still-shadow]');
    } catch (e) { return false; }
  }
  // Listener installation is tracked separately from sheet coverage: an
  // off→on toggle un-covers and re-covers every root, and a second listener
  // per root would double-feed the burst guard.
  const shadowListenerRoots = new WeakSet();
  function coverShadowRoot(root) {
    if (!root) return;
    stillPostersIn(root);
    if (root.__stillCovered) {
      // A component library may have reassigned adoptedStyleSheets since
      // (Lit's adoptStyles), dropping the sheet — re-adopt on this scan.
      if (shadowSheet && !shadowRootCovered(root)) {
        try { root.adoptedStyleSheets = [...root.adoptedStyleSheets, shadowSheet]; } catch (e) {}
      }
      // A nested declarative root can arrive after its parent was first
      // covered (streamed SSR fragments, setHTMLUnsafe); document-level
      // querySelectorAll never descends here, so walk it on rescans too.
      coverOpenShadowRoots(root);
      return;
    }
    root.__stillCovered = true;
    if (typeof WeakRef === 'function') coveredRoots.push(new WeakRef(root));
    if (!shadowListenerRoots.has(root)) {
      shadowListenerRoots.add(root);
      try {
        root.addEventListener('animationstart', (e) => {
          if (!enabled || siteAllowed) return;
          const t = e.target;
          if (!t || typeof t.getAnimations !== 'function') return;
          try { for (const a of startedAnimations(e)) neutralizeAnimation(a); } catch (err) {}
        }, { capture: true, passive: true });
        root.addEventListener('load', onImageLoad, { capture: true, passive: true });
      } catch (e) {}
    }
    stillImagesIn(root);
    if (!shadowRootCovered(root)) {
      try {
        if ('adoptedStyleSheets' in root && typeof CSSStyleSheet === 'function') {
          if (!shadowSheet) { shadowSheet = new CSSStyleSheet(); shadowSheet.replaceSync(SHADOW_CSS); }
          root.adoptedStyleSheets = [...root.adoptedStyleSheets, shadowSheet];
        } else {
          const st = document.createElement('style');
          st.setAttribute('data-still-shadow', '');
          st.textContent = SHADOW_CSS;
          root.appendChild(st);
        }
      } catch (e) {}
    }
    cancelAnimationsIn(root);
    coverOpenShadowRoots(root); // nested roots
  }
  function coverOpenShadowRoots(scope) {
    if (!enabled || siteAllowed) return;
    try {
      const nodes = scope.querySelectorAll('*');
      for (const el of nodes) if (el.shadowRoot) coverShadowRoot(el.shadowRoot);
    } catch (e) {}
  }
  // scanAll runs on every mutation batch; a whole-document walk each time is
  // the cost scanBackgroundImages already learned to avoid. Imperative roots
  // are covered by the main world at attachShadow(), so this walk only has to
  // find declarative roots (and stand in when a CSP drops the main world) —
  // at most once a second, with a trailing walk so nothing is missed.
  const SHADOW_WALK_MS = 1000;
  let lastShadowWalk = -Infinity, shadowWalkTimer = null;
  function scheduleShadowWalk() {
    const now = performance.now();
    if (now - lastShadowWalk >= SHADOW_WALK_MS) {
      lastShadowWalk = now;
      coverOpenShadowRoots(document);
    } else if (!shadowWalkTimer) {
      shadowWalkTimer = setTimeout(() => {
        shadowWalkTimer = null;
        lastShadowWalk = performance.now();
        coverOpenShadowRoots(document);
      }, SHADOW_WALK_MS - (now - lastShadowWalk));
    }
  }
  function liveCoveredRoots() {
    const out = [];
    for (const ref of coveredRoots) { const r = ref.deref(); if (r) out.push(r); }
    return out;
  }
  function uncoverShadowRoots() {
    for (const root of liveCoveredRoots()) {
      try {
        if (shadowSheet && root.adoptedStyleSheets) {
          root.adoptedStyleSheets = root.adoptedStyleSheets.filter((sh) => sh !== shadowSheet);
        }
        root.querySelectorAll(':scope > style[data-still-shadow]').forEach((st) => st.remove());
      } catch (e) {}
      root.__stillCovered = false;
    }
    coveredRoots.length = 0;
  }
  function cancelAnimationsIn(root) {
    try {
      for (const child of root.children) {
        for (const a of child.getAnimations({ subtree: true })) neutralizeAnimation(a);
      }
    } catch (e) {}
  }

  const api = typeof browser !== 'undefined' ? browser : chrome;

  // --- Per-host CSS rule pack ---
  // host-rules.json is a curated list of `!important` CSS overrides for sites
  // where our general defenses don't catch all motion (e.g. JS-driven jQuery
  // animations against elements with predictable class names — see
  // president.mit.edu's `.curtain-bar`). Rules are pinned with `!important`
  // so they beat any inline styles the page's animation library writes per
  // frame — the animation still "runs", but each frame's value is overridden
  // before paint, so nothing visibly moves. Async-loaded but applied before
  // the kinds of animations we target typically fire (jQuery animate triggers
  // on image-load events, hundreds of ms after document_start).
  if (api.runtime && typeof api.runtime.getURL === 'function') {
    fetch(api.runtime.getURL('host-rules.json'))
      .then((r) => r.json())
      .then((rules) => {
        const list = rules[location.hostname];
        if (!list || !list.length) return;
        // checkState() is async and may have run before this fetch resolves.
        // If it concluded the extension is disabled / site is allowlisted,
        // skip the inject — otherwise the sheet would land in the DOM after
        // the cleanup pass and stick around forever (e.g. allowlisting
        // president.mit.edu would still pin curtain bars at left:100%).
        if (!enabled || siteAllowed) return;
        const sheet = document.createElement('style');
        sheet.id = '__still-host-rules';
        sheet.textContent = list.join('\n');
        (document.head || document.documentElement).appendChild(sheet);
      })
      .catch(() => {});
  }

  // --- Helpers: wrap callback APIs to handle both Promise (Safari) and callback (Chrome) ---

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

  function sendMsg(msg) {
    try {
      const result = api.runtime.sendMessage(msg);
      if (result && typeof result.then === 'function') {
        result.catch(() => {});
      }
    } catch (e) {}
  }

  // --- State ---

  // The site this frame belongs to, for the allowlist. blob:, data:, srcdoc
  // and about:blank frames have no hostname of their own, so they follow the
  // nearest ancestor that has one: allowing a site must allow these too.
  function siteHost() {
    if (location.hostname) return location.hostname;
    try {
      for (const origin of location.ancestorOrigins || []) {
        if (origin && origin !== 'null') return new URL(origin).hostname;
      }
    } catch (e) {}
    return '';
  }

  function checkState() {
    storageGet(['enabled', 'allowlist']).then((result) => {
      enabled = result.enabled !== false;
      const allowlist = result.allowlist || [];
      siteAllowed = allowlist.includes(siteHost());

      // Signal the main-world patch (canvas freezing lives there and has no
      // storage access). Setting this on <html> makes it skip new freezes and,
      // via its observer, undo any freeze already applied before storage
      // resolved. Cleared when enabled so a re-enable path isn't left blocked.
      try {
        if (!enabled || siteAllowed) document.documentElement.setAttribute('data-still-off', '');
        else document.documentElement.removeAttribute('data-still-off');
      } catch (e) {}
      // data-still-on: "state resolved and protection active". The main-world
      // play() refusal waits for this rather than treating a missing
      // data-still-off as on — a rejected play() can't be undone the way an
      // early canvas freeze can, so an allowlisted site must never see one
      // in the ms before storage answers.
      try {
        if (enabled && !siteAllowed) document.documentElement.setAttribute('data-still-on', '');
        else document.documentElement.removeAttribute('data-still-on');
      } catch (e) {}

      if (!enabled || siteAllowed) {
        style.remove();
        shadowTemplate.remove();
        uncoverShadowRoots();
        // Also drop the per-host CSS rule pack — otherwise allowlisting a
        // site that has a host-rules entry (e.g. president.mit.edu) would
        // leave the curtain bars permanently pinned at left:100%, since the
        // !important rule keeps overriding the page's inline-style writes.
        document.getElementById('__still-host-rules')?.remove();
        if (pseudoStillSheet) pseudoStillSheet.disabled = true;
        // Release pinned custom props — the page's own writes resume having
        // effect on its next update (scroll event etc.); no restore needed.
        unpinAllStyles();
        document.querySelectorAll('img[data-still="replacing"]').forEach((img) => {
          img.dataset.still = '';
          img.style.visibility = '';
        });
      } else {
        // Note: init() short-circuits via `initialized` after its first run,
        // so flipping disabled→enabled on the same page won't re-inject
        // `style`, the host-rules sheet, or re-scan for missed images. The
        // popup's expected UX is "toggle requires reload to take effect" and
        // this preserves that. If we ever want hot re-enable, init() and the
        // host-rules injector would both need to be made idempotent.
        init();
      }
    });
  }

  api.runtime.onMessage.addListener((msg) => {
    if (msg.type === 'stateChanged') checkState();
    if (!enabled || siteAllowed) return;
    if (msg.type === 'gifBlocked') noteBlockedGif(msg.url);
    if (msg.type === 'animatedURL') {
      flaggedAnimatedURLs.add(msg.url);
      document.querySelectorAll('img').forEach((img) => {
        const src = img.currentSrc || img.src;
        if (src === msg.url && img.dataset.still !== 'replaced') {
          replaceWithPlaceholder(img);
        }
      });
    }
  });

  // --- URL helpers ---

  function isDefinitelyAnimated(src) {
    if (!src) return false;
    if (DATA_GIF_RE.test(src)) return true;
    return GIF_EXT_RE.test(src);
  }

  function isMaybeAnimated(src) {
    if (!src) return false;
    return MAYBE_ANIMATED_EXT_RE.test(src);
  }

  function hasStaticExtension(src) {
    if (!src) return false;
    return STATIC_EXT_RE.test(src);
  }

  function isExtensionless(src) {
    if (!src) return false;
    if (src.startsWith('data:')) return false;
    return !GIF_EXT_RE.test(src) && !MAYBE_ANIMATED_EXT_RE.test(src) &&
           !STATIC_EXT_RE.test(src) && !OPEN_PROBE_EXT_RE.test(src);
  }

  // --- Replace image with placeholder ---

  function freezeDimensions(img) {
    // The stand-in's size says nothing about the picture it replaced.
    if (isBlockedGif(img)) return;
    // Pin the layout box BEFORE swapping src: the placeholder SVG is 100×100
    // intrinsic, so an intrinsically-sized image would reflow (e.g. a
    // 1814×504 hero collapsing to 100×100) and everything below it jumps —
    // masonry grids re-layout under the user mid-scroll (measured on
    // giphy.com; scroll "page jumps" are a reported migraine trigger).
    // width/height attrs are presentational hints: they pin intrinsically-
    // sized images but lose to any page CSS, so responsive layouts keep
    // control.
    if (img.getAttribute('width') || img.getAttribute('height')) return;
    let w = img.offsetWidth;
    let h = img.offsetHeight;
    if (!(w > 0 && h > 0)) {
      // Not laid out (display:none subtree etc.) — fall back to the
      // original resource's intrinsic size, captured before the swap.
      w = img.naturalWidth;
      h = img.naturalHeight;
    }
    if (w > 0 && h > 0) {
      try {
        img.setAttribute('width', String(w));
        img.setAttribute('height', String(h));
      } catch (e) {}
    }
  }

  // Verdicts arrive one probe at a time, so applying each instantly makes
  // tiles pop in one-by-one during scroll (measured on giphy.com: roughly
  // one tile per frame dribbling in over ~750ms after each scroll step).
  // Queue hidden→visible state flips and flush them together so a batch
  // appears in a single paint. Only used for images that are currently
  // HIDDEN (probing) — delaying those is fail-safe. Never used for the
  // fail-open Path B2, where a delay would extend visible animation.
  const revealQueue = [];
  let revealTimer = null;
  function queueReveal(fn) {
    revealQueue.push(fn);
    if (revealTimer) return;
    revealTimer = setTimeout(() => {
      revealTimer = null;
      const q = revealQueue.splice(0);
      for (const f of q) { try { f(); } catch (e) {} }
    }, 120);
  }

  function replaceWithPlaceholder(img) {
    const originalSrc = img.currentSrc || img.src;
    replacedURLs.add(originalSrc);

    freezeDimensions(img);
    clearPictureSources(img);
    if (img.srcset) img.srcset = '';
    img.src = PLACEHOLDER;
    img.dataset.still = 'replaced';
    img.style.visibility = '';
    lockImage(img);
    sendMsg({ type: 'imageFrozen' });
  }

  // --- GIFs blocked at the network (Chrome 128+, see background.js) ---
  // The network rule swaps every GIF for a transparent 8x6 picture, so nothing
  // here is needed to stop motion. What is left to do is show the GIF's first
  // frame in its place: GIFs that never move are common on older sites, and
  // would otherwise be missing.
  const BLOCKED_GIF_W = 8, BLOCKED_GIF_H = 6;
  const NETWORK_GIF_RULE = (() => {
    const m = /Chrome\/(\d+)/.exec(navigator.userAgent);
    return !!m && Number(m[1]) >= 128;
  })();

  function isBlockedGif(img) {
    if (!img.complete || img.naturalWidth !== BLOCKED_GIF_W || img.naturalHeight !== BLOCKED_GIF_H) return false;
    const src = img.currentSrc || img.src;
    return /^https?:/i.test(src) && img.__stillNotGif !== src;
  }

  const withoutHash = (url) => url.replace(/#.*$/, '');
  const gifStills = new Map();     // url -> Promise<reply>
  const gifStillSrc = new Map();   // url -> data: URL, once known
  function gifStill(rawUrl) {
    const url = withoutHash(rawUrl);
    let p = gifStills.get(url);
    if (!p) {
      p = Promise.resolve()
        .then(() => api.runtime.sendMessage({ type: 'gifStill', url }))
        .then((r) => r || { ok: false }, () => ({ ok: false }))
        .then((r) => {
          if (r.src) gifStillSrc.set(url, r.src);
          if (!r.ok) gifStills.delete(url);
          return r;
        });
      gifStills.set(url, p);
    }
    return p;
  }

  function showGifStill(img) {
    const src = img.currentSrc || img.src;
    if (img.dataset.still === 'replacing' && img.__stillPending === src) return;
    img.__stillPending = src;
    img.dataset.still = 'replacing'; // hidden by our stylesheet meanwhile
    img.style.visibility = '';
    gifStill(src).then((r) => {
      if (img.__stillPending !== src) return;
      img.__stillPending = null;
      if (img.dataset.still !== 'replacing') return; // the page moved on
      if ((img.currentSrc || img.src) !== src) {
        img.dataset.still = '';
        processImage(img);
        return;
      }
      if (!enabled || siteAllowed) { img.dataset.still = ''; return; }
      if (r.ok && !r.gif && isBlockedGif(img)) { // a genuine 8x6 picture
        img.__stillNotGif = src;
        img.dataset.still = 'static';
        return;
      }
      if (!r.src) { replaceWithPlaceholder(img); return; }
      clearPictureSources(img);
      if (img.srcset) img.srcset = '';
      img.__stillFrame = r.src;
      guardStill(img);
      // Not locked, unlike the placeholder: if the page moves on to another
      // picture that is fine, because a GIF would be swapped out again.
      img.src = r.src;
      img.dataset.still = 'still';
      watchStill(img);
      if (r.animated) sendMsg({ type: 'imageFrozen' });
    });
  }

  // A page whose CSP forbids data: images can't show a still; blank beats a
  // broken-image icon.
  function guardStill(img) {
    if (img.__stillGuarded) return;
    img.__stillGuarded = true;
    img.addEventListener('error', () => {
      if (img.__stillFrame && img.src === img.__stillFrame) img.style.visibility = 'hidden';
    });
  }

  // --- Pages that switch between GIFs ---
  // Stills are only still if they stay put: a page that swaps one GIF for the
  // next on a timer (radar loops, slideshows) would animate through their
  // first frames. Same contract as the number and SVG holds: the picture on
  // screen stays while changes keep coming, and the newest one lands when they
  // stop. One or two changes land shortly after they are made.
  const GIF_HOLD_MS = 350;
  const GIF_HOLD_MAX_MS = 3000;
  const GIF_RUN_CHANGES = 3;   // changes before the wait follows the page's pace
  function gifHoldDelay(run) {
    const now = performance.now();
    const gap = now - run.at;
    if (gap > GIF_HOLD_MAX_MS) run.n = 0;
    run.n++;
    run.at = now;
    return run.n >= GIF_RUN_CHANGES ? Math.min(GIF_HOLD_MAX_MS, Math.max(GIF_HOLD_MS, gap * 2.5)) : GIF_HOLD_MS;
  }

  // The page changed `attr` on `el` (the <img> showing a still, or a <source>
  // beside it). Returns true when the change is being held.
  const newGifRun = () => ({ n: 0, at: -Infinity, timer: null, want: null });
  function holdGifChange(img, el, attr, value = el.getAttribute(attr)) {
    const run = img.__gifRun || (img.__gifRun = newGifRun());
    img.__stillOwn = img.__stillWant = null;
    let url = '';
    try { url = new URL(attr === 'src' ? value : value.trim().split(/[\s,]+/)[0], document.baseURI).href; } catch (e) {}
    clearTimeout(run.timer);
    if (!/^https?:/i.test(url) || hasStaticExtension(url) || isMaybeAnimated(url) || OPEN_PROBE_EXT_RE.test(url)) {
      run.want = null;
      img.__stillFrame = null;
      return false; // not a GIF by its address: the usual checks apply
    }
    const want = run.want = img.__stillWant = { el, attr, value };
    if (el !== img || attr !== 'src') el.removeAttribute(attr);
    img.src = img.__stillFrame; // before anything paints
    const release = () => {
      clearTimeout(run.timer);
      run.want = null;
      img.__stillFrame = img.__stillWant = null;
      img.dataset.still = '';
      el.setAttribute(attr, value);
    };
    const answer = gifStill(url);
    run.timer = setTimeout(() => {
      answer.then((r) => {
        if (run.want !== want) return;
        if (!r.src || !enabled || siteAllowed) { release(); return; }
        run.want = null;
        img.__stillWant = null;
        img.__stillFrame = r.src;
        img.src = r.src;
      });
    }, gifHoldDelay(run));
    // Not a GIF after all (a lazy-loaded photo): no reason to wait.
    answer.then((r) => { if (run.want === want && r.ok && !r.gif) release(); });
    return true;
  }

  // An attribute of an <img> that shows a still has changed. Returns true when
  // there is nothing more to do about it.
  function onStillImgChange(img, el, attr) {
    if (!img.__stillFrame) return false;
    if (el.getAttribute(attr) === (el === img && attr === 'src' ? img.__stillFrame : null)) return true; // our own write
    if (el === img && attr === 'srcset' && !img.srcset) return true;
    if (el.getAttribute(attr) === null) { img.__stillFrame = img.__stillOwn = img.__stillWant = null; return false; } // the page removed it
    if (holdGifChange(img, el, attr)) return true;
    img.dataset.still = '';
    return false;
  }
  const stillImgObserver = new MutationObserver((mutations) => {
    if (!enabled || siteAllowed) return;
    for (const m of mutations) onStillImgChange(m.target, m.target, m.attributeName);
  });

  // The same loops can be built from several elements instead of one: each
  // tick puts in a new <img>, or shows the next of a pile of them. Every one
  // has its own first frame, so the hold has to pass between elements. These
  // work on both kinds of still: an <img>, and an element's background.
  const shownStill = (el) => (el.tagName === 'IMG' ? el.__stillFrame : bgStills.get(el)?.still) || null;
  function lendStill(el, still) { // show another element's still for now
    if (shownStill(el) === still) return;
    if (el.tagName === 'IMG') {
      el.__stillOwn = el.__stillOwn || el.__stillFrame;
      el.src = el.__stillFrame = still;
    } else {
      const st = bgStills.get(el);
      st.own = st.own || st.still;
      st.still = still;
      blockBackground(el, [['background-image', still]]);
    }
  }
  function returnStill(el) {
    if (!shownStill(el)) return; // the page has moved on
    if (el.tagName === 'IMG') {
      if (el.__stillOwn) el.src = el.__stillFrame = el.__stillOwn;
      el.__stillOwn = null;
    } else {
      const st = bgStills.get(el);
      if (st.own) { st.still = st.own; blockBackground(el, [['background-image', st.own]]); }
      st.own = null;
    }
  }

  // 1. Replaced elements. A new one takes over the picture of the one it
  // replaced, and its own lands once the replacing stops. "Replaced" means put
  // in the same place among its siblings, so a list that drops an item at one
  // end and gains one at the other doesn't count.
  const lastRemoval = new WeakMap(); // parent -> { prev, next, nodes, imgs, bgs, at }
  const bgHeirs = new WeakMap();     // added node -> stills its backgrounds take over
  const within = (nodes, sel) => nodes.flatMap((n) => n.nodeType !== Node.ELEMENT_NODE ? []
    : [...(n.matches(sel) ? [n] : []), ...n.querySelectorAll(sel)]);
  const stillsOf = (nodes) => ({ // what removed nodes were showing
    imgs: within(nodes, 'img').filter((i) => i.__stillFrame && !i.isConnected)
      .map((i) => ({ still: i.__stillFrame, run: i.__gifRun || newGifRun() })),
    bgs: within(nodes, '[data-still-bg]').filter((e) => !e.isConnected && bgStills.get(e)?.still)
      .map((e) => ({ ...bgStills.get(e) })),
  });
  function passOnStills(mutations) {
    // Indexed first: a page being parsed arrives as thousands of additions.
    const removals = new Map(); // record -> what it took away, if that was showing stills
    const byParent = new Map();
    for (const m of mutations) {
      if (m.type !== 'childList' || !m.removedNodes.length) continue;
      const nodes = [...m.removedNodes], stills = stillsOf(nodes);
      if (!stills.imgs.length && !stills.bgs.length) continue;
      const gone = { prev: m.previousSibling, next: m.nextSibling, nodes, ...stills, at: performance.now() };
      removals.set(m, gone);
      if (byParent.has(m.target)) byParent.get(m.target).push(gone); else byParent.set(m.target, [gone]);
    }
    for (const m of mutations) {
      if (m.type !== 'childList' || !(byParent.has(m.target) || lastRemoval.has(m.target))) continue;
      if (removals.has(m)) lastRemoval.set(m.target, removals.get(m));
      if (!m.addedNodes.length) continue;
      const added = [...m.addedNodes];
      let gone = lastRemoval.get(m.target);
      if (gone && performance.now() - gone.at <= GIF_HOLD_MAX_MS &&
          ((m.previousSibling === gone.prev && m.nextSibling === gone.next) ||
           gone.nodes.includes(m.previousSibling) || gone.nodes.includes(m.nextSibling))) {
        lastRemoval.delete(m.target);
      } else { // added first, and the old one removed after
        gone = byParent.get(m.target)?.find((g) => added.includes(g.prev) || added.includes(g.next));
        if (!gone) continue;
      }
      if (gone.imgs.length) {
        const imgs = within(added, 'img').filter((i) => i.isConnected);
        if (imgs.length === gone.imgs.length) imgs.forEach((img, i) => takeOverStill(img, gone.imgs[i]));
      }
      if (gone.bgs.length) {
        const bgs = [...gone.bgs];
        for (const n of added) bgHeirs.set(n, bgs);
      }
    }
  }
  function takeOverStill(img, { still, run }) {
    if (img.dataset.still === 'replaced' || img.dataset.still === 'static') return;
    img.__gifRun = run;
    const want = img.__stillWant;
    if (img.__stillFrame && !want) { // an element the page keeps and puts back
      const own = img.__stillOwn || img.__stillFrame;
      clearTimeout(run.timer);
      run.want = null;
      const delay = gifHoldDelay(run);
      if (own === still) return;
      lendStill(img, still);
      run.timer = setTimeout(() => returnStill(img), delay);
      return;
    }
    let el = img, attr = img.getAttribute('srcset') ? 'srcset' : 'src', value;
    if (want) ({ el, attr, value } = want);
    else {
      const sources = img.closest('picture')?.querySelectorAll('source[srcset]') || [];
      if (sources.length > 1) return; // no telling which one the browser will pick
      if (sources.length) { el = sources[0]; attr = 'srcset'; }
      value = el.getAttribute(attr);
    }
    if (!value) return;
    img.__stillPending = null;
    img.__stillFrame = still;
    guardStill(img);
    if (!holdGifChange(img, el, attr, value)) return;
    img.dataset.still = 'still';
    img.style.visibility = '';
    watchStill(img);
  }
  // A background's first look, if it replaced an element that showed a still.
  function inheritBackgroundStill(el) {
    for (let n = el; n; n = n.parentNode) {
      const old = bgHeirs.get(n)?.shift();
      if (old) {
        bgStills.set(el, { n: old.n, at: old.at, timer: null, value: null, still: old.still, own: null, want: null });
        return;
      }
    }
  }
  // Document-level observers can't see into shadow roots.
  const stillRootObserver = new MutationObserver((mutations) => {
    if (enabled && !siteAllowed) passOnStills(mutations);
  });

  // 2. Piles of elements in the same place, shown one at a time. When a
  // different one comes to the front, it keeps showing the picture that was in
  // front before, until the switching stops.
  const STACK_LEVELS = 3;  // how far above an element its pile can be gathered
  const STACK_MAX = 60;    // more than this is a gallery; not worth measuring
  const STILL_SEL = 'img[data-still="still"], [data-still-bg="blocked"]';
  const stacks = new WeakMap(); // container -> { slots, observer }
  function watchStill(el) {
    const root = el.getRootNode();
    if (root !== document && el.isConnected) {
      if (el.tagName === 'IMG') stillImgObserver.observe(el, { attributes: true, attributeFilter: ['src', 'srcset'] });
      if (!root.__stillSwapsWatched) {
        root.__stillSwapsWatched = true;
        stillRootObserver.observe(root, { childList: true, subtree: true });
      }
    }
    // Measuring forces layout, and a gallery's stills land one by one.
    newStills.add(el);
    if (!newStillsTimer) newStillsTimer = setTimeout(findPiles, 50);
  }
  const newStills = new Set();
  let newStillsTimer = null;
  function findPiles() {
    newStillsTimer = null;
    const counts = new Map(), boxes = new Set();
    for (const el of newStills) {
      // The widest nearby container, as long as going wider finds more stills.
      let box = null, most = 1, up = el.parentElement;
      for (let i = 0; i < STACK_LEVELS && up && up !== document.documentElement; i++, up = up.parentElement) {
        if (!counts.has(up)) counts.set(up, up.querySelectorAll(STILL_SEL).length);
        const n = counts.get(up);
        if (n > STACK_MAX) break;
        if (n > most) { most = n; box = up; }
      }
      if (box) boxes.add(box);
    }
    newStills.clear();
    if (enabled && !siteAllowed) boxes.forEach(watchPile);
  }
  function watchPile(box) {
    let stack = stacks.get(box);
    if (!stack) {
      // A pile inside this one, found while the page was loading, is now ours.
      for (const inner of box.querySelectorAll('*')) {
        const old = stacks.get(inner);
        if (old) { old.observer.disconnect(); old.slots.forEach(landSlot); stacks.delete(inner); }
      }
      stack = { slots: [], observer: null };
      stack.observer = new MutationObserver((mutations) => {
        if (!enabled || siteAllowed) return;
        const by = mutations.filter((m) => m.type === 'childList' ||
          (!/^(src|srcset|width|height|data-still.*)$/.test(m.attributeName) &&
           (shownStill(m.target) || m.target.querySelector(STILL_SEL))));
        if (by.length) checkStack(box, stack, by);
      });
      stack.observer.observe(box, { subtree: true, childList: true, attributes: true });
      stacks.set(box, stack);
    }
    checkStack(box, stack);
  }
  function landSlot(slot) {
    clearTimeout(slot.timer);
    slot.lent.forEach(returnStill);
    slot.lent.clear();
  }
  function checkStack(box, stack, by = []) {
    const els = [...box.querySelectorAll(STILL_SEL)].filter(shownStill);
    if (els.length > STACK_MAX) { stack.observer.disconnect(); stack.slots.forEach(landSlot); return; }
    const wait = (slot, delay) => {
      clearTimeout(slot.timer);
      slot.delay = delay;
      slot.timer = setTimeout(() => landSlot(slot), delay);
    };
    const origin = box.getBoundingClientRect();
    const seen = [];
    els.forEach((el, order) => {
      if (!el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return;
      const b = el.getBoundingClientRect();
      if (!b.width || !b.height) return;
      const z = []; // outermost first
      for (let n = el; n && n !== box; n = n.parentElement) z.unshift(parseInt(getComputedStyle(n).zIndex, 10) || 0);
      seen.push({ el, z, order, x: b.left - origin.left, y: b.top - origin.top, w: b.width, h: b.height });
    });
    const above = (a, b) => {
      for (let i = 0; i < Math.min(a.z.length, b.z.length); i++) if (a.z[i] !== b.z[i]) return a.z[i] - b.z[i];
      return a.order - b.order;
    };
    seen.sort(above);
    const samePlace = (a, b) => {
      const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
      const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
      return w > 0 && h > 0 && w * h > 0.5 * Math.max(a.w * a.h, b.w * b.h);
    };
    const fronts = [];
    for (const s of seen) {
      const i = fronts.findIndex((f) => samePlace(f, s));
      if (i < 0) fronts.push(s); else fronts[i] = s;
    }
    for (const front of fronts) {
      const slot = stack.slots.find((s) => samePlace(s.at, front));
      if (!slot) {
        stack.slots.push({ at: front, el: front.el, still: shownStill(front.el), run: newGifRun(), timer: null, delay: 0, changedAt: 0, lent: new Set() });
        continue;
      }
      slot.at = front;
      if (slot.el === front.el) {
        slot.still = shownStill(front.el);
        // A page that switches by opacity may still be at it while the motion
        // hold keeps this one in front, so writes it withheld count too. Only
        // those, and only for so long: anything else near a pile can tick
        // forever, and the new picture has to land.
        const left = slot.changedAt + GIF_HOLD_MAX_MS - performance.now();
        if (slot.lent.size && left > 0 && by.some((m) => m.target !== box && m.target.style?.opacity && m.target.hasAttribute('data-still-motion') &&
            [...slot.lent].some((el) => m.target.contains(el)))) wait(slot, Math.min(slot.delay, left));
        continue;
      }
      const still = shownStill(slot.el) || slot.still;
      slot.el = front.el;
      slot.changedAt = performance.now();
      slot.still = still;
      if (shownStill(front.el) !== still) { lendStill(front.el, still); slot.lent.add(front.el); }
      wait(slot, gifHoldDelay(slot.run));
    }
    if (stack.slots.length > STACK_MAX) stack.slots.splice(0, stack.slots.length - STACK_MAX).forEach(landSlot);
  }

  // For verdicts that can arrive before the image itself: with the network
  // rule on, wait for the load so the first frame can be shown, not the icon.
  function replaceWhenLoaded(img) {
    if (!NETWORK_GIF_RULE || !/^https?:/i.test(img.currentSrc || img.src)) { replaceWithPlaceholder(img); return; }
    // Not only blocked ones: a GIF too small for the rule, or answered by the
    // page's own service worker, still has a first frame worth showing.
    if (img.complete) { showGifStill(img); return; }
    const src = img.currentSrc || img.src;
    img.dataset.still = 'replacing';
    img.style.visibility = '';
    const go = () => {
      if (img.dataset.still !== 'replacing' || (img.currentSrc || img.src) !== src) return;
      showGifStill(img);
    };
    img.addEventListener('load', go, { once: true });
    img.addEventListener('error', go, { once: true });
  }

  // Images whose address gives no hint (a .jpg that is really a GIF) and
  // images inside shadow roots are recognised when they load.
  function onImageLoad(e) {
    const img = e.target;
    if (!enabled || siteAllowed || !img || img.tagName !== 'IMG') return;
    if (img.dataset.still === 'replaced') return;
    if (isBlockedGif(img)) showGifStill(img);
  }
  const stillImagesIn = (root) => {
    root.querySelectorAll('img').forEach((img) => { if (isBlockedGif(img)) showGifStill(img); });
  };

  // GIFs used by CSS (backgrounds, list markers, ::before and ::after) and by
  // image buttons and SVG. Looking for where one is used reads the style of
  // every element, so addresses are collected first and handled together.
  const CSS_URL_RE = /url\("((?:[^"\\]|\\.)*)"\)/g;
  const blockedGifs = new Set();
  let blockedGifTimer = null;
  function noteBlockedGif(url) {
    blockedGifs.add(url);
    scheduleStillPass();
  }
  function scheduleStillPass() {
    if (blockedGifTimer) return;
    blockedGifTimer = setTimeout(() => { blockedGifTimer = null; showStyleStills(); }, 150);
  }

  const cssUrls = (value) => [...value.matchAll(CSS_URL_RE)].map((m) => withoutHash(m[1]));
  // `value` with its GIFs swapped for their first frames, or null while any
  // of them is unknown.
  function withStills(value) {
    let ok = true;
    const out = value.replace(CSS_URL_RE, (all, raw) => {
      const url = withoutHash(raw);
      if (!blockedGifs.has(url) && !GIF_URL_RE.test(all)) return all;
      const src = gifStillSrc.get(url);
      if (!src) ok = false;
      return 'url("' + src + '")';
    });
    return ok ? out : null;
  }

  // Pseudo-elements have no inline style, so theirs are set by rule.
  const pseudoStillIds = new Map(); // rule body -> id
  let pseudoStillSheet = null;
  function setPseudoStill(el, pseudo, prop, value) {
    const body = pseudo + ' { ' + prop + ': ' + value + ' !important; }';
    let id = pseudoStillIds.get(body);
    if (!id) {
      id = String(pseudoStillIds.size + 1);
      pseudoStillIds.set(body, id);
      if (!pseudoStillSheet) {
        pseudoStillSheet = document.createElement('style');
        pseudoStillSheet.id = '__still-gif-stills';
        (document.head || document.documentElement).appendChild(pseudoStillSheet);
      }
      pseudoStillSheet.append('[data-still-gif~="' + id + '"]' + body + '\n');
    }
    const ids = new Set((el.getAttribute('data-still-gif') || '').split(' ').filter(Boolean));
    ids.add(id);
    el.setAttribute('data-still-gif', [...ids].join(' '));
  }

  async function showStyleStills() {
    if (!enabled || siteAllowed) return;
    // Ones shown by an <img> are handled there. Only look for the rest.
    const shown = new Set();
    for (const img of document.images) shown.add(withoutHash(img.__stillPending || img.currentSrc || img.src));
    const wanted = new Set([...blockedGifs].filter((u) => !shown.has(u)));
    if (!wanted.size) return;
    const uses = (value) => !!value && value.includes('url(') && cssUrls(value).some((u) => wanted.has(u));

    const hits = []; // [read current value, apply still value, value when found]
    const visit = (root, pseudos) => {
      for (const el of root.querySelectorAll('*')) {
        if (!el.style) continue;
        if (el.tagName === 'IMG') continue;
        const attr = el.tagName === 'INPUT' && el.type === 'image' ? 'src'
          : el.tagName === 'image' ? (el.hasAttribute('href') ? 'href' : 'xlink:href') : null;
        if (attr && el.getAttribute(attr)) {
          let url = '';
          try { url = withoutHash(new URL(el.getAttribute(attr), document.baseURI).href); } catch (e) {}
          if (wanted.has(url)) {
            const read = () => el.getAttribute(attr);
            hits.push([url, read, () => el.setAttribute(attr, gifStillSrc.get(url)), read()]);
          }
        }
        const cs = getComputedStyle(el);
        for (const prop of ['background-image', 'list-style-image']) {
          const read = () => getComputedStyle(el).getPropertyValue(prop);
          const value = cs.getPropertyValue(prop);
          if (uses(value)) hits.push([value, read, (v) => {
            blockBackground(el, [[prop, prop === 'background-image' ? 'none' : v]]);
            if (prop === 'background-image') showBackgroundStill(el, value);
          }, value]);
        }
        if (!pseudos) continue;
        for (const pseudo of ['::before', '::after']) {
          const ps = getComputedStyle(el, pseudo);
          if (ps.content === 'none') continue;
          for (const prop of ['background-image', 'content']) {
            const read = () => getComputedStyle(el, pseudo).getPropertyValue(prop);
            const value = ps.getPropertyValue(prop);
            if (uses(value)) hits.push([value, read, (v) => setPseudoStill(el, pseudo, prop, v), value]);
          }
        }
      }
    };
    visit(document, true);
    for (const root of liveCoveredRoots()) visit(root, false); // our rule can't reach pseudo-elements there

    const needed = new Set();
    for (const [value] of hits) {
      for (const u of value.includes('url(') ? cssUrls(value) : [value]) if (wanted.has(u)) needed.add(u);
    }
    await Promise.all([...needed].map(gifStill));
    if (!enabled || siteAllowed) return;
    for (const [value, read, apply, found] of hits) {
      const still = value.includes('url(') ? withStills(value) : gifStillSrc.get(value);
      try { if (still && read() === found) apply(still); } catch (e) {}
    }
  }

  function clearPictureSources(img) {
    const picture = img.closest('picture');
    if (!picture) return;
    picture.querySelectorAll('source').forEach((source) => {
      source.removeAttribute('srcset');
      source.removeAttribute('src');
    });
  }

  function lockImage(img) {
    if (img.__stillLocked) return;
    img.__stillLocked = true;

    const descriptor = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'src');

    Object.defineProperty(img, 'src', {
      get() {
        return descriptor.get.call(this);
      },
      set(val) {
        if (val === PLACEHOLDER) {
          descriptor.set.call(this, val);
        }
        // Everything else is silently dropped
      },
      configurable: true
    });

    const srcsetDescriptor = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'srcset');
    if (srcsetDescriptor) {
      Object.defineProperty(img, 'srcset', {
        get() { return srcsetDescriptor.get.call(this); },
        set() { /* drop */ },
        configurable: true
      });
    }
  }

  // --- Animation detection for WebP/APNG (partial fetch) ---

  function isAnimatedWebPBuffer(bytes) {
    // Fast check: VP8X header at byte 20 has an animation flag (bit 1).
    // RIFF(4) + size(4) + WEBP(4) + VP8X(4) + chunk_size(4) = offset 20
    if (bytes.length > 20 &&
        bytes[12] === 0x56 && bytes[13] === 0x50 && bytes[14] === 0x38 && bytes[15] === 0x58) {
      if (bytes[20] & 0x02) return true;
    }
    // Fallback: scan for ANMF chunk which indicates animation frames.
    // Bound is length - 3 (not - 4): a marker occupying the final 4 bytes
    // must still be checked.
    for (let i = 0; i < bytes.length - 3; i++) {
      if (bytes[i] === 0x41 && bytes[i+1] === 0x4E && bytes[i+2] === 0x4D && bytes[i+3] === 0x46) return true;
    }
    return false;
  }

  function isAnimatedPNGBuffer(bytes) {
    // Look for acTL chunk which indicates APNG animation
    for (let i = 0; i < bytes.length - 3; i++) {
      if (bytes[i] === 0x61 && bytes[i+1] === 0x63 && bytes[i+2] === 0x54 && bytes[i+3] === 0x4C) return true;
    }
    return false;
  }

  function isAnimatedAVIFBuffer(bytes) {
    // Animated AVIF (image sequence) declares the 'avis' brand in its ftyp
    // box; still AVIF uses 'avif'. The ftyp box is the first box in the
    // file, so scanning the first 64 bytes covers major + compatible brands
    // without ever reading codec payload (no false-positive risk).
    const limit = Math.min(bytes.length - 3, 64);
    for (let i = 8; i < limit; i++) {
      if (bytes[i] === 0x61 && bytes[i+1] === 0x76 && bytes[i+2] === 0x69 && bytes[i+3] === 0x73) return true;
    }
    return false;
  }

  // Read at most `limit` bytes of a response body. We ask for
  // `Range: bytes=0-4095`, but many CDNs ignore Range and return 200 with
  // the FULL body — `res.arrayBuffer()` would then buffer the entire file,
  // double-downloading every probed image (the probe races the renderer's
  // own fetch). Stream just the prefix and cancel.
  function readFirstBytes(res, limit) {
    if (res.status === 206 || !res.body || typeof res.body.getReader !== 'function') {
      return res.arrayBuffer().then((buf) => new Uint8Array(buf));
    }
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    const concat = () => {
      // Hard-cap at `limit`: a single read() chunk can carry the whole body
      // (fast/local origins), and scanning past the requested window would
      // make classification depend on network chunking.
      const out = new Uint8Array(Math.min(total, limit));
      let o = 0;
      for (const c of chunks) {
        const room = out.length - o;
        if (room <= 0) break;
        out.set(room >= c.length ? c : c.subarray(0, room), o);
        o += Math.min(c.length, room);
      }
      return out;
    };
    const pump = () => reader.read().then(({ done, value }) => {
      if (done) return concat();
      chunks.push(value);
      total += value.length;
      if (total >= limit) {
        reader.cancel().catch(() => {});
        return concat();
      }
      return pump();
    });
    return pump();
  }

  // --- Per-URL probe memoization ---
  // Pages repeat the same asset across many <img> elements (product grids,
  // avatars, emoji). Probing each element separately costs a network
  // round-trip per instance and holds each one hidden while its own probe
  // resolves — most of the visible "pop-in" on real pages. Memoize by URL so
  // repeats resolve from the same promise. Transient verdicts ('unknown' /
  // null, e.g. a Cloudflare interstitial 403) are evicted so the load-event
  // retry paths get a fresh probe instead of the stale failure.
  const probeCache = new Map();
  function memoProbe(prefix, url, fn) {
    const key = prefix + url;
    let p = probeCache.get(key);
    if (!p) {
      p = fn(url).then((result) => {
        if (result === 'unknown' || result === null || result === undefined) {
          probeCache.delete(key);
        }
        return result;
      });
      probeCache.set(key, p);
    }
    return p;
  }

  function classifyFrameBytes(u, bytes) {
    if (u.match(/\.webp(\?|$)/i)) return isAnimatedWebPBuffer(bytes);
    if (u.match(/\.apng(\?|$)/i)) return isAnimatedPNGBuffer(bytes);
    // Check both if unclear
    return isAnimatedWebPBuffer(bytes) || isAnimatedPNGBuffer(bytes);
  }

  function bytesViaBackground(url) {
    // Byte-level sibling of probeViaBackground: the service worker's Range
    // fetch is not bound by page CORS, so it can read file prefixes from
    // CDNs with no Access-Control-Allow-Origin (i.ytimg.com an_webp hover
    // thumbnails). Resolves a Uint8Array or null.
    try {
      const p = api.runtime.sendMessage({ type: 'byteProbe', url });
      if (!p || typeof p.then !== 'function') return Promise.resolve(null);
      return p.then((r) => (r && r.ok && Array.isArray(r.bytes) && r.bytes.length)
        ? Uint8Array.from(r.bytes) : null)
        .catch(() => null);
    } catch (e) {
      return Promise.resolve(null);
    }
  }

  function checkAnimationByPartialFetch(url) {
    // Fetch first 4KB — enough to find ANMF (WebP) or acTL (APNG) markers.
    // A CORS-rejected local fetch retries through the background worker
    // before giving up. Resolves true/false, or null when both fail (treated
    // as static by callers — fail open — but not memoized, so a later retry
    // can succeed).
    return memoProbe('pf:', url, (u) => fetch(u, {
      credentials: 'omit',
      headers: { 'Range': 'bytes=0-4095' }
    })
      .then((res) => readFirstBytes(res, 4096))
      .then((bytes) => classifyFrameBytes(u, bytes))
      .catch(() => bytesViaBackground(u)
        .then((bytes) => (bytes ? classifyFrameBytes(u, bytes) : null))));
  }

  // --- Fail-open probes for .png/.svg/.avif (Path B2) ---
  // These stay visible while we check (hiding every PNG on every page would
  // flicker constantly), and get replaced if the probe finds animation —
  // typically within one round-trip of first paint.

  function checkSVGAnimated(url) {
    return fetch(url, { credentials: 'omit' })
      .then((r) => (r.ok ? r.text() : ''))
      .then((text) => {
        if (!text) return null;
        // SMIL animation elements, or CSS keyframes that are actually
        // referenced by an animation property (requiring both avoids
        // flagging files that ship unused keyframe defs).
        if (/<(animateTransform|animateMotion|animate|set)[\s>]/i.test(text)) return true;
        if (/@keyframes/i.test(text) && /animation(-name)?\s*:/i.test(text)) return true;
        return false;
      })
      .catch(() => null);
  }

  function checkOpenProbe(url) {
    return memoProbe('op:', url, (u) => {
      if (/\.svg(\?|$)/i.test(u)) return checkSVGAnimated(u);
      const classify = (bytes) => {
        if (/\.avif(\?|$)/i.test(u)) return isAnimatedAVIFBuffer(bytes);
        return isAnimatedPNGBuffer(bytes);
      };
      return fetch(u, { credentials: 'omit', headers: { 'Range': 'bytes=0-4095' } })
        .then((res) => readFirstBytes(res, 4096))
        .then(classify)
        .catch(() => bytesViaBackground(u)
          .then((bytes) => (bytes ? classify(bytes) : null)));
    });
  }

  // --- Detect animation for extensionless URLs ---
  // Two-step: HEAD to get content-type, then partial fetch if needed.
  // Returns 'animated', 'static', or 'unknown'. 'unknown' means HEAD failed
  // or returned a content-type we can't classify (e.g., a Cloudflare
  // interstitial returning text/html with status 403 before the page passes
  // verification). Caller should defer the decision in that case.

  function classifyByContentType(rawCt) {
    const ct = (rawCt || '').toLowerCase();
    if (ct.includes('image/gif')) return 'animated';
    if (ct.includes('image/jpeg') || ct.includes('image/svg') ||
        ct.includes('image/bmp')) return 'static';
    if (ct.includes('image/webp') || ct.includes('image/png') ||
        ct.includes('image/apng') || ct.includes('image/avif')) return 'frame-data';
    return 'unknown';
  }

  function probeViaBackground(url) {
    // Content-script fetch is bound by page CORS, so cross-origin CDN URLs
    // without Access-Control-Allow-Origin reject with TypeError. The service
    // worker runs in the extension's own origin and uses our manifest
    // host_permissions, so it can read response headers for any URL we're
    // authorized for. Used as a fallback when the local HEAD throws.
    // (newyorker.com homepage is the canonical case — animated GIFs are
    // served from media.newyorker.com via URLs ending in `/undefined`.)
    try {
      const p = api.runtime.sendMessage({ type: 'headProbe', url });
      if (!p || typeof p.then !== 'function') return Promise.resolve('unknown');
      return p.then((response) => {
        if (!response || !response.ok) return 'unknown';
        const cls = classifyByContentType(response.contentType);
        // 'frame-data' means we'd need byte-level inspection (animated WebP /
        // APNG marker) — that's also a cross-origin range fetch we can't do
        // from the content script, and we don't currently round-trip the
        // bytes through the service worker. Treat as unknown for now.
        return cls === 'frame-data' ? 'unknown' : cls;
      }).catch(() => 'unknown');
    } catch (e) {
      return Promise.resolve('unknown');
    }
  }

  // Classify a file prefix by its magic bytes rather than by a header.
  function classifyByMagic(bytes) {
    if (!bytes || bytes.length < 12) return 'unknown';
    const ascii = (o, n) => String.fromCharCode.apply(null, bytes.subarray(o, o + n));
    if (ascii(0, 3) === 'GIF') return 'animated';
    if (ascii(0, 4) === 'RIFF' && ascii(8, 4) === 'WEBP') {
      return isAnimatedWebPBuffer(bytes) ? 'animated' : 'static';
    }
    if (bytes[0] === 0x89 && ascii(1, 3) === 'PNG') {
      return isAnimatedPNGBuffer(bytes) ? 'animated' : 'static';
    }
    if (ascii(4, 4) === 'ftyp') return isAnimatedAVIFBuffer(bytes) ? 'animated' : 'static';
    if (bytes[0] === 0xFF && bytes[1] === 0xD8) return 'static'; // JPEG
    return 'unknown';
  }

  // Range GET of the first 4KB, locally then through the service worker, and
  // classify by magic bytes. Used when HEAD can't answer: signed-URL object
  // stores (Aliyun OSS, S3 presigned) sign the method, so HEAD on a GET-signed
  // URL is a 403, and image proxies in front of them (GitHub's camo) pass that
  // through as a 404. That is how README animated WebPs on github.com leaked
  // (QwenLM/Qwen-SVG, 2026-12-10).
  function sniffExtensionless(u) {
    return fetch(u, { credentials: 'omit', headers: { 'Range': 'bytes=0-4095' } })
      .then((res) => (res.ok ? readFirstBytes(res, 4096) : null))
      .catch(() => null)
      .then((bytes) => (bytes && bytes.length ? bytes : bytesViaBackground(u)))
      .then(classifyByMagic)
      .catch(() => 'unknown');
  }

  function detectAnimationForExtensionless(url) {
    return memoProbe('hd:', url, (u) => fetch(u, { method: 'HEAD', credentials: 'omit' })
      .then((res) => {
        if (!res.ok) return sniffExtensionless(u);
        const cls = classifyByContentType(res.headers.get('content-type'));
        if (cls === 'animated' || cls === 'static') return cls;
        // 'frame-data' (WebP / PNG / AVIF need byte inspection) or a content
        // type we can't classify: read the bytes.
        return sniffExtensionless(u);
      })
      .catch(() => probeViaBackground(u).then((cls) =>
        (cls === 'animated' || cls === 'static') ? cls : sniffExtensionless(u))));
  }

  // --- Spacer detection ---
  // Skip tiny images (spacers, tracking pixels) — not worth replacing.
  // Check both natural size and declared HTML/CSS size, because
  // declarativeNetRequest may redirect a 1x1.gif to frozen.svg,
  // changing naturalWidth to the SVG's dimensions.
  // Filename patterns that are almost certainly spacers / tracking pixels.
  // Tight match: the spacer keyword must be the exact filename basename (no
  // `-suffix` variants), optionally followed by `.trans`/`.blank`/etc. before
  // the extension. This avoids false negatives on real GIFs whose name
  // happens to contain one of these keywords (e.g., `clear-skies.gif`).
  //   matches: 1x1.gif, blank.gif, spacer.gif, transparent.gif,
  //            1x1.trans.gif, blank.spacer.gif (dot-separated infix), etc.
  //   does NOT match: clear-skies.gif, blank-square.gif, blank-spacer.gif,
  //                   1x1-foo.gif (hyphenated variants don't satisfy the
  //                   dot-separator requirement in the optional group)
  const SPACER_URL_HINT_RE =
    /(?:^|\/)(?:1x1|blank|spacer|transparent|pixel|clear|empty)(?:\.(?:trans|spacer|blank|empty|clear))?\.(?:gif|png)(?:$|\?)/i;

  function isSpacer(img) {
    const nw = img.naturalWidth;
    const nh = img.naturalHeight;
    // Only trust natural dimensions when the current src has actually
    // finished loading. `img.complete` is false after `src` is reassigned
    // and before the new resource has loaded; trusting nw/nh then would
    // let a real animated GIF leak through after a lazy-load swap from a
    // 1×1 placeholder (whose nw/nh briefly remain as 1×1).
    if (img.complete && nw > 0 && nh > 0 && nw <= 1 && nh <= 1) return true;
    // HTML width="1" height="1" attrs. Only trust alongside natural-dim
    // confirmation: homedepot.com sets width="1" height="1" on real `<img>`
    // elements that CSS (`sui-w-full sui-h-full`) sizes to the container,
    // so the attrs are a layout placeholder, not a 1×1 spacer. Without
    // natural-dim corroboration we'd mark a 1814×504 animated hero static.
    const aw = parseInt(img.getAttribute('width'), 10);
    const ah = parseInt(img.getAttribute('height'), 10);
    if (aw <= 1 && ah <= 1 && aw > 0 && ah > 0 &&
        img.complete && nw > 0 && nh > 0 && nw <= 4 && nh <= 4) return true;
    // Zero layout size + tiny natural — collapsed-parent genuine spacer.
    // Don't catch large-natural images in collapsed parents: those are
    // real images temporarily hidden by their layout chain, not spacers.
    if (img.offsetWidth === 0 && img.offsetHeight === 0 &&
        nw > 0 && nh > 0 && nw <= 4 && nh <= 4) return true;
    // Filename hints — classic spacer names (1x1.trans.gif, blank.gif, etc.).
    // Narrow match: spacer keyword must be the filename basename, not a prefix.
    const src = img.currentSrc || img.src || '';
    if (SPACER_URL_HINT_RE.test(src)) return true;
    return false;
  }

  // Check if a data:image/gif URI is actually animated (has multiple frames).
  // Single-frame GIFs (spacers, static icons) should not be replaced.
  function isAnimatedDataGif(src) {
    // Look for the Netscape application extension block that signals animation:
    // bytes 0x21 0xFF 0x0B "NETSCAPE"
    // For data URIs we can decode and check.
    try {
      const b64 = src.split(/[;,]/)[2];
      if (!b64) return true; // can't parse, assume animated
      const bin = atob(b64);
      // Search for 0x21 0xFF (application extension introducer)
      for (let i = 0; i < bin.length - 3; i++) {
        if (bin.charCodeAt(i) === 0x21 && bin.charCodeAt(i + 1) === 0xFF) {
          return true; // has application extension — likely animated
        }
      }
      return false; // no animation extension found — single-frame GIF
    } catch (e) {
      return true; // can't decode, assume animated to be safe
    }
  }

  // --- Process each image ---

  function processImage(img) {
    if (!enabled || siteAllowed) return;
    if (img.dataset.still === 'replaced' || img.dataset.still === 'replacing') return;

    const src = img.currentSrc || img.src;
    if (img.__stillFrame && src === img.__stillFrame) return; // showing its first frame
    if (isBlockedGif(img)) { showGifStill(img); return; }

    // --- Path A: .gif or data:image/gif — replace immediately (always animated) ---
    if (isDefinitelyAnimated(src)) {
      // Skip tiny spacer/tracking pixels — mark static so CSS unhides them.
      // isSpacer is reliable once the image has loaded (naturalWidth>0); a
      // URL-filename match is also reliable without waiting.
      if (isSpacer(img)) { img.dataset.still = 'static'; return; }
      // For data: GIF URIs, check if actually animated (skip single-frame GIFs)
      if (DATA_GIF_RE.test(src) && !isAnimatedDataGif(src)) { img.dataset.still = 'static'; return; }
      // Not yet loaded and no URL hint — could still be a 1×1 spacer we can't
      // tell about yet. Hide until we know (defer via load event). Without
      // this, a race between page parse and our scan would have us either
      // (a) falsely replace a lazy-load placeholder (blocks the page's src
      // swap), or (b) flash the placeholder-as-pause-icon. The probing
      // state + visibility:hidden mirrors what we do for extensionless URLs.
      if (!img.complete || (img.naturalWidth === 0 && img.naturalHeight === 0)) {
        img.dataset.still = 'probing';
        img.style.visibility = 'hidden';
        const settle = () => {
          if (img.dataset.still !== 'probing') return; // handled when it loaded
          // src swapped mid-probe (lazy-load) — the observer deliberately
          // ignores src changes while probing, so decide here against the
          // NEW resource instead of stale evidence about the old one.
          if ((img.currentSrc || img.src) !== src) {
            img.dataset.still = '';
            img.style.visibility = '';
            processImage(img);
            return;
          }
          if (isSpacer(img)) {
            img.dataset.still = 'static';
            img.style.visibility = '';
          } else {
            img.dataset.still = '';
            replaceWhenLoaded(img);
          }
        };
        // Batch the reveal: the img is hidden during the probe, so deferring
        // the state flip by one flush window is fail-safe, and grouped flips
        // stop the one-tile-per-frame dribble on grid pages.
        img.addEventListener('load', () => queueReveal(settle), { once: true });
        // If the image fails to load (broken URL), unhide rather than leave
        // the viewport empty. It'll be re-checked if src changes.
        img.addEventListener('error', () => {
          if (img.dataset.still === 'probing') {
            img.dataset.still = 'static';
            img.style.visibility = '';
          }
        }, { once: true });
        return;
      }
      replaceWhenLoaded(img);
      return;
    }

    // --- Path B: known static extension — skip. One wrinkle: our CSS may be
    // pre-hiding this img via a srcset substring match (e.g. srcset mentions
    // ".webp" variants while src is the .jpg fallback). Unhide via
    // data-still="static" — but only once loading settles, so we mark the
    // resource that actually won selection, not the fallback. ---
    if (hasStaticExtension(src)) {
      if (matchesHide(img)) {
        if (img.complete) {
          img.dataset.still = 'static';
        } else {
          img.addEventListener('load', () => { img.dataset.still = ''; processImage(img); }, { once: true });
          img.addEventListener('error', () => { if (!img.dataset.still) img.dataset.still = 'static'; }, { once: true });
        }
      }
      return;
    }

    // --- Path B2: .png/.svg/.avif — usually static, but APNG ships as .png,
    // SVG-in-<img> can run SMIL/CSS animations, and animated AVIF exists.
    // Probe fail-OPEN: the image stays visible while we check and is replaced
    // if animation is found. State is 'checking' (not 'probing') on purpose:
    // the MutationObserver still re-dispatches on src swaps, so a lazy-load
    // to .gif mid-check is caught immediately rather than after the probe. ---
    if (OPEN_PROBE_EXT_RE.test(src)) {
      if (img.dataset.still === 'checking' || img.dataset.still === 'checked' ||
          img.dataset.still === 'static') return;
      img.dataset.still = 'checking';
      checkOpenProbe(src).then((animated) => {
        if (img.dataset.still !== 'checking') return; // re-dispatched meanwhile
        if ((img.currentSrc || img.src) !== src) {
          img.dataset.still = '';
          processImage(img);
          return;
        }
        if (animated) {
          replaceWithPlaceholder(img);
        } else {
          // 'checked' carries no CSS rule — we never hid the image, so we
          // must not force `visibility: visible` on it either (that would
          // override page-managed visibility, e.g. carousel off-slides).
          // 'static' only when our own stylesheet is hiding it.
          img.dataset.still = matchesHide(img) ? 'static' : 'checked';
        }
      });
      return;
    }

    // --- Path C: flagged by webRequest header inspection ---
    if (flaggedAnimatedURLs.has(src)) {
      img.dataset.still = 'replacing';
      replaceWithPlaceholder(img);
      return;
    }

    // --- Path D: .webp/.apng — check if actually animated (most aren't) ---
    if (isMaybeAnimated(src)) {
      if (img.dataset.still === 'probing' || img.dataset.still === 'static') return;
      img.dataset.still = 'probing';

      checkAnimationByPartialFetch(src).then((animated) => queueReveal(() => {
        if (img.dataset.still !== 'probing') return; // handled when it loaded
        // src swapped mid-probe — re-dispatch against the new resource.
        // (Checked at flush time, inside the queued closure, so the batch
        // delay can't reintroduce the stale-verdict race.)
        if ((img.currentSrc || img.src) !== src) {
          img.dataset.still = '';
          processImage(img);
          return;
        }
        if (animated) {
          replaceWithPlaceholder(img);
        } else {
          img.dataset.still = 'static';
        }
      }));
      return;
    }

    // --- Path E: extensionless URL — hide, then HEAD + partial fetch to check ---
    if (isExtensionless(src)) {
      if (img.dataset.still === 'probing' || img.dataset.still === 'static') return;
      img.dataset.still = 'probing';
      img.style.visibility = 'hidden';

      const apply = (result) => queueReveal(() => {
        if (img.dataset.still !== 'probing') return; // handled when it loaded
        // src swapped mid-probe (lazy-load placeholder → real image). The
        // old URL's verdict must not be applied: it could replace a now-
        // static image or, worse, mark data-still="static" (visible
        // !important) while the element now shows an animated GIF.
        // (Checked at flush time, inside the queued closure.)
        if ((img.currentSrc || img.src) !== src) {
          img.dataset.still = '';
          img.style.visibility = '';
          processImage(img);
          return;
        }
        if (result === 'animated') {
          replaceWhenLoaded(img);
        } else {
          // 'static' or final 'unknown' — fail open (show image). The retry
          // path below already handled the recoverable-unknown case.
          img.dataset.still = 'static';
          img.style.visibility = '';
        }
      });

      detectAnimationForExtensionless(src).then((result) => {
        if (result !== 'unknown') {
          apply(result);
          return;
        }
        // HEAD failed at scan time. Common cause: the page navigated through
        // Cloudflare's "Just a moment..." interstitial, our scan ran on the
        // pre-verification document, and the resource was 403'd. Defer the
        // decision until the image actually loads — by then the resource is
        // definitely fetchable, and a fresh HEAD will return real headers.
        const retry = () => detectAnimationForExtensionless(src).then(apply);
        if (img.complete) {
          // Image is already done loading. Either it succeeded
          // (naturalWidth > 0 → retry the HEAD now that the resource is
          // definitely live) or it errored (naturalWidth === 0 → no
          // future load/error event will fire, so settle as static now;
          // otherwise the image would stay visibility:hidden forever).
          if (img.naturalWidth > 0) retry();
          else apply('static');
        } else {
          img.addEventListener('load', retry, { once: true });
          img.addEventListener('error', () => apply('static'), { once: true });
        }
      });
      return;
    }

    // --- Path F: no usable URL yet (empty src, srcset not yet resolved) ---
    // Our CSS may still be pre-hiding this img via a srcset/<picture>
    // substring match, and srcset resolution mutates no attribute (so the
    // observer never fires). Re-dispatch once the browser has selected and
    // loaded a resource; unhide if it never loads.
    if (!src && matchesHide(img) && !img.__stillAwaitingSrc) {
      img.__stillAwaitingSrc = true;
      img.addEventListener('load', () => {
        img.__stillAwaitingSrc = false;
        img.dataset.still = '';
        processImage(img);
      }, { once: true });
      img.addEventListener('error', () => {
        img.__stillAwaitingSrc = false;
        if (!img.dataset.still) img.dataset.still = 'static';
      }, { once: true });
    }
  }

  // --- CSS background-image GIF detection ---

  let bgChecked = new WeakSet();

  // An animated GIF can reach the screen through more than background-image.
  // act.mit.edu's click cursor is a solid green div whose `mask-image` is a
  // spinning moiré GIF: background-image is `none`, so the old background-only
  // check never saw it, and Still showed the animation.
  const GIF_URL_RE = /url\(["']?[^"')]*\.gif(\?[^"')]*)?["']?\)/i;

  // Properties we overrode, with the page's inline values, so an element that
  // stops being a loader (class "loading" → "done") gets its own look back.
  const bgBlocked = new WeakMap(); // el -> [[prop, value, priority, ours], ...]

  function blockBackground(el, props) {
    const saved = bgBlocked.get(el) || [];
    for (const [prop, value] of props) {
      if (!saved.some((s) => s[0] === prop)) {
        saved.push([prop, el.style.getPropertyValue(prop), el.style.getPropertyPriority(prop), value]);
      }
      el.style.setProperty(prop, value, 'important');
      // As the browser spells it, so unblockBackground recognises it as ours.
      saved.find((s) => s[0] === prop)[3] = el.style.getPropertyValue(prop);
    }
    bgBlocked.set(el, saved);
    el.dataset.stillBg = 'blocked';
  }

  // Show a GIF background's first frame. The caller has just overridden the
  // background, or is about to leave that to us. Changes that come in quick
  // succession are held, as for images (see gifHoldDelay).
  const bgStills = new WeakMap(); // el -> { n, at, timer, value, still, want }
  const notGifs = new Set();      // background addresses that turned out not to be GIFs

  const maybeGifUrl = (u) => /^https?:/i.test(u) && !notGifs.has(u) && (blockedGifs.has(u) || GIF_EXT_RE.test(u) ||
    !(hasStaticExtension(u) || isMaybeAnimated(u) || OPEN_PROBE_EXT_RE.test(u)));
  // Known to be a blocked GIF, or a new address without a telling extension on
  // an element whose last background was a GIF.
  function mayBeGifBackground(el, value) {
    if (!NETWORK_GIF_RULE || !value || !value.includes('url(')) return false;
    const urls = cssUrls(value);
    return urls.some((u) => blockedGifs.has(u)) || (bgStills.has(el) && urls.some(maybeGifUrl));
  }

  function showBackgroundStill(el, value) {
    if (!bgStills.has(el)) inheritBackgroundStill(el);
    let st = bgStills.get(el);
    if (!st) { st = { n: 0, at: -Infinity, timer: null, value: null, still: null, own: null, want: null }; bgStills.set(el, st); }
    if (st.still) blockBackground(el, [['background-image', st.still]]); // keep what is on screen
    if (value === st.want || (st.still && value === st.value && !st.want)) return;
    clearTimeout(st.timer);
    const delay = gifHoldDelay(st);
    st.want = value;
    const land = () => {
      if (st.want !== value) return;
      st.want = null;
      const ours = (bgBlocked.get(el) || []).find((s) => s[0] === 'background-image');
      if (!ours || el.style.getPropertyValue('background-image') !== ours[3]) return; // the page moved on
      const urls = cssUrls(value);
      if (!urls.some((u) => gifStillSrc.has(u)) && urls.every((u) => notGifs.has(u) || !maybeGifUrl(u))) {
        st.still = st.own = st.value = null;
        unblockBackground(el);
        return;
      }
      const still = withStills(value);
      if (!still) { st.still = st.own = st.value = null; blockBackground(el, [['background-image', 'none']]); return; }
      blockBackground(el, [['background-image', still]]);
      st.value = value;
      st.own = null;
      st.still = el.style.getPropertyValue('background-image');
      watchStill(el);
    };
    const known = Promise.all(cssUrls(value).filter(maybeGifUrl).map((u) => gifStill(u).then((r) => {
      if (r.ok && !r.gif) notGifs.add(u);
    })));
    // The first GIF on an element has nothing to hold: show it right away.
    if (st.n === 1 && !st.still) known.then(land);
    else st.timer = setTimeout(() => { known.then(land); }, delay);
  }

  function unblockBackground(el) {
    for (const [prop, value, priority, ours] of bgBlocked.get(el) || []) {
      // The page has written its own value over ours since: that one is newer.
      if (el.style.getPropertyValue(prop) !== ours || el.style.getPropertyPriority(prop) !== 'important') continue;
      if (value) el.style.setProperty(prop, value, priority);
      else el.style.removeProperty(prop);
    }
    bgBlocked.delete(el);
    delete el.dataset.stillBg;
  }

  // Returns the overrides that still this element's GIFs, or null if it has
  // none. Read-only, so callers can check many elements before writing.
  function gifOverrides(el, cs) {
    const isGif = (v) => !!v && v !== 'none' && GIF_URL_RE.test(v);
    const props = [];
    if (isGif(cs.backgroundImage) || mayBeGifBackground(el, cs.backgroundImage)) props.push(['background-image', 'none']);
    if (isGif(cs.borderImageSource)) props.push(['border-image-source', 'none']);
    if (isGif(cs.maskImage || cs.webkitMaskImage)) {
      // Without its mask the element would paint as a solid block of its
      // background. There is no faithful still version of an animated mask,
      // so hide an element that is only decoration; one that holds content
      // keeps its content and loses the mask.
      props.push(['mask-image', 'none'], ['-webkit-mask-image', 'none']);
      if (!el.children.length && !el.textContent.trim()) props.push(['visibility', 'hidden']);
    }
    return props.length ? props : null;
  }

  function scanBackgroundImages() {
    // querySelectorAll('*') is expensive — limit to elements likely to have bg images
    const candidates = document.querySelectorAll('div, span, a, section, aside, figure, li, td, button, header, footer, i, p, input, textarea, select');
    for (const el of candidates) {
      if (bgChecked.has(el)) continue;
      const cs = getComputedStyle(el);
      const has = (v) => v && v !== 'none';
      if (!has(cs.backgroundImage) && !has(cs.maskImage || cs.webkitMaskImage) && !has(cs.borderImageSource)) {
        // Negative-cache, but only once the page has fully loaded: caching
        // "no image" while stylesheets are still arriving would
        // permanently skip an element whose gif applies late.
        // Without this cache, every mutation-triggered scan re-ran
        // getComputedStyle (a forced style resolution) on nearly every
        // element on the page — the dominant scan cost on large pages.
        if (document.readyState === 'complete') bgChecked.add(el);
        continue;
      }
      bgChecked.add(el);
      const bg = cs.backgroundImage;
      const props = gifOverrides(el, cs);
      if (props) blockBackground(el, props);
      if (props && NETWORK_GIF_RULE && props[0][0] === 'background-image') showBackgroundStill(el, bg);
    }
  }

  // Loading spinners (MIT Atlas: `.loader-img { background: url(….gif) }`)
  // appear exactly while the page is busy, so the idle-time scan above can
  // arrive after the spinner has already played. Elements that were just added
  // or restyled are checked here instead, inside the MutationObserver callback,
  // which runs before the browser paints them. Capped per batch so a huge
  // insert can't stall the page; whatever is left goes to the idle scan.
  const BG_BATCH_MAX = 400;
  function checkBackgroundsNow(roots) {
    if (!enabled || siteAllowed) return;
    const els = new Set();
    let overflow = false;
    for (const root of roots) {
      if (!root.isConnected) continue;
      // Descendants too: `.busy .status { … }` restyles below the changed node.
      for (const el of [root, ...root.querySelectorAll('*')]) {
        if (!el.style) continue;
        bgChecked.delete(el);
        if (els.size < BG_BATCH_MAX) els.add(el);
        else overflow = true;
      }
    }
    // Our own override hides what the page now wants, so lift it before
    // reading. Nothing paints between here and the writes below.
    for (const el of els) {
      if (bgBlocked.has(el)) unblockBackground(el);
      // The page may no longer want a GIF on this ::before / ::after.
      if (el.hasAttribute('data-still-gif')) { el.removeAttribute('data-still-gif'); scheduleStillPass(); }
    }
    const hits = [];
    for (const el of els) {
      const cs = getComputedStyle(el);
      const props = gifOverrides(el, cs);
      if (props) hits.push([el, props, cs.backgroundImage]);
      else if (bgStills.has(el)) { // no GIF now: nothing on screen to keep, but the pace still counts
        const st = bgStills.get(el);
        clearTimeout(st.timer);
        st.still = st.own = st.value = st.want = null;
      }
    }
    for (const [el, props, bg] of hits) {
      bgChecked.add(el);
      blockBackground(el, props);
      if (NETWORK_GIF_RULE && props[0][0] === 'background-image') showBackgroundStill(el, bg);
    }
    if (overflow) scheduleScan();
  }

  // A stylesheet that finishes loading can give any existing element a GIF
  // background without a DOM mutation. ('load' doesn't bubble, but capture
  // listeners on document see it.)
  function watchStylesheetLoads() {
    document.addEventListener('load', (e) => {
      const t = e.target;
      if (!enabled || siteAllowed || !t || t.tagName !== 'LINK') return;
      bgChecked = new WeakSet();
      scanBackgroundImages();
    }, { capture: true, passive: true });
  }

  // --- SVG SMIL animation removal ---

  function killSVGAnimations() {
    // Pause all SVG elements' built-in animation timelines
    document.querySelectorAll('svg').forEach((svg) => {
      try { if (svg.pauseAnimations) svg.pauseAnimations(); } catch (e) {}
    });
    // Remove SMIL animation elements
    document.querySelectorAll('animate, animateTransform, animateMotion, set').forEach((el) => {
      el.remove();
    });
  }

  // --- Pause all videos + neuter image-substitute video previews ---

  // URL patterns for inline videos used as animated-image substitutes —
  // muted, playsinline, aria-hidden previews that ordinary autoplay blockers
  // (Safari's built-in, StopTheMadness Pro) let through because there's no
  // `autoplay` attribute and `muted+playsinline` is exempt under spec.
  // First entry: Google Shopping's AR product spin previews on the SERP.
  const VIDEO_PREVIEW_BLOCKLIST_RE = /\/\/[^/]*\.gstatic\.com\/search-ar-dev\//i;

  function videoSrcs(v) {
    const out = [];
    if (v.currentSrc) out.push(v.currentSrc);
    if (v.src) out.push(v.src);
    v.querySelectorAll('source').forEach((s) => { if (s.src) out.push(s.src); });
    return out;
  }

  function isVideoPreviewToBlock(v) {
    return videoSrcs(v).some((s) => VIDEO_PREVIEW_BLOCKLIST_RE.test(s));
  }

  function blockVideoPreview(v) {
    if (v.dataset.stillVideo === 'blocked') return;
    v.dataset.stillVideo = 'blocked';
    try { v.pause(); } catch (e) {}
    try { v.removeAttribute('autoplay'); } catch (e) {}
    // Override .play() on this specific element so JS-triggered playback
    // (Google's IntersectionObserver / hover handlers) becomes a no-op.
    // We resolve the returned Promise to keep callers from throwing.
    try {
      Object.defineProperty(v, 'play', {
        value: function () { return Promise.resolve(); },
        writable: false,
        configurable: false,
      });
    } catch (e) {}
  }

  // Autoplay policy: a video is kept paused until playback is user-initiated.
  // Re-pause on every scan (autoplay implementations retry), EXCEPT videos
  // marked data-still-user-play — set when playback starts close to a real
  // user gesture. Two independent writers set that mark:
  //   1. main-world-patch.js's play() override, via navigator.userActivation
  //      (synchronous with the play call — most reliable);
  //   2. the gesture tracker below — capture-phase listeners in the isolated
  //      world, which keeps working when a strict CSP drops the main-world
  //      patch (google.com's require-trusted-types-for is the canonical case).
  // Without the exemption, every DOM mutation triggered a scan that re-paused
  // ALL videos, including ones the user deliberately started — YouTube kept
  // pausing mid-watch (user report 2026-07-01).
  //
  // A gesture is NOT a blank check, though (user report 2026-08-17: dismissing
  // Threads' login modal — a click outside the dialog, or Escape — let the
  // profile-feed video that scrolled in moments later autoplay). Clicks only
  // authorize a play they plausibly caused: the click landed on the video
  // itself (padded rect — player control bars hang just outside), or the video
  // started loading a resource AFTER the click (SPA thumbnail click → watch
  // page player). Keydowns stay target-agnostic because players bind shortcuts
  // (space/k) at the document level with body focus — but Escape never counts;
  // Chrome itself excludes it from activation-triggering events, and its main
  // real-world meaning is "dismiss the dialog", not "play".
  // Pointer position is kept in PAGE coordinates: the play can come seconds
  // after the click, and scrolling in between would drag a stale viewport
  // point across unrelated videos.
  const GESTURE_WINDOW_MS = 2000;
  const CLICK_PAD_PX = 40;
  let lastPointerAt = -Infinity, lastPointerX = 0, lastPointerY = 0;
  let lastPointerHref = '';
  const recordPointer = (x, y) => {
    lastPointerAt = performance.now();
    lastPointerX = x + window.scrollX; lastPointerY = y + window.scrollY;
    lastPointerHref = location.href;
  };
  let lastKeyAt = -Infinity;
  // Is this event on a carousel's previous/next arrow? Such a click asks for
  // the next picture, never for playback — but the arrow lies on top of the
  // media, so the "click landed on the video" rule authorized the video under
  // it, and the slide that moved into that spot (user report 2026-12-31,
  // instagram.com). Told by geometry, not wording, so it works in any
  // language: a small control at the left or right edge of a much larger box,
  // about halfway up. A player's own controls sit in the middle or along the
  // bottom; a control labelled as playback never counts.
  // Keep in step with the copy in main-world-patch.js.
  const ARROW_NOT_RE = /play|pause|watch|video|track|episode|song/i;
  const ARROW_LABEL_RE = /^(next|prev|previous|go back|back|forward)$|\bslide\b/i;
  function isCarouselArrow(e) {
    try {
      let b = e.composedPath ? e.composedPath()[0] : e.target;
      if (b && b.nodeType !== 1) b = b.parentElement;
      b = b && b.closest('button, a, [role="button"]');
      if (!b) return false;
      const label = (b.getAttribute('aria-label') || b.getAttribute('title') || b.textContent || '').trim();
      if (ARROW_NOT_RE.test(label)) return false;
      const r = b.getBoundingClientRect();
      if (!r.width || !r.height || r.width > 80 || r.height > 120) return false;
      const named = ARROW_LABEL_RE.test(label);
      for (let p = b.parentElement, i = 0; p && i < 8; p = p.parentElement, i++) {
        const q = p.getBoundingClientRect();
        if (q.width < 200 || q.width < r.width * 3) continue;
        if (q.height < 200 || q.height < r.height * 3) {
          // A wide, short box is a list row or a control bar, unless the
          // control says it is an arrow.
          if (named) continue;
          return false;
        }
        const x = (r.left + r.width / 2 - q.left) / q.width;
        const y = (r.top + r.height / 2 - q.top) / q.height;
        return (x < 0.2 || x > 0.8) && y > 0.3 && y < 0.7;
      }
    } catch (err) {}
    return false;
  }
  // Moving a carousel along withdraws every earlier permission too: a video
  // the user played on one slide must not start again by itself when they
  // come back to it. One that is playing right now is left alone.
  function noteCarouselMove() {
    lastPointerAt = -Infinity; lastKeyAt = -Infinity;
    try {
      document.querySelectorAll('video[data-still-user-play]').forEach((v) => {
        if (v.paused) v.removeAttribute('data-still-user-play');
      });
    } catch (e) {}
  }
  // A touch that becomes a scroll is not a tap on what it started over (see
  // the same rule in main-world-patch.js: a flick beginning on a feed video
  // used to authorize its next autoplay). Past tap slop, or once the browser
  // takes the gesture for scrolling, the point is voided; the time is kept.
  const TAP_SLOP_PX = 12;
  let touchX0 = 0, touchY0 = 0;
  const voidPointer = () => { lastPointerX = NaN; lastPointerY = NaN; };
  try {
    document.addEventListener('pointerdown', (e) => {
      if (isCarouselArrow(e)) { noteCarouselMove(); return; }
      recordPointer(e.clientX, e.clientY);
    }, { capture: true, passive: true });
  } catch (e) {}
  try {
    document.addEventListener('touchstart', (e) => {
      if (isCarouselArrow(e)) { noteCarouselMove(); return; }
      const t = e.touches && e.touches[0];
      recordPointer(t ? t.clientX : 0, t ? t.clientY : 0);
      touchX0 = t ? t.clientX : 0; touchY0 = t ? t.clientY : 0;
    }, { capture: true, passive: true });
    document.addEventListener('touchmove', (e) => {
      const t = e.touches && e.touches[0];
      if (t && (Math.abs(t.clientX - touchX0) > TAP_SLOP_PX ||
                Math.abs(t.clientY - touchY0) > TAP_SLOP_PX)) voidPointer();
    }, { capture: true, passive: true });
    ['touchcancel', 'pointercancel'].forEach((type) => {
      document.addEventListener(type, voidPointer, { capture: true, passive: true });
    });
  } catch (e) {}
  try {
    document.addEventListener('keydown', (e) => {
      // Left/right arrows page through pictures or seek; they never mean "play".
      if (e.key === 'Escape' || e.key === 'ArrowLeft' || e.key === 'ArrowRight') return;
      if ((e.key === 'Enter' || e.key === ' ') && isCarouselArrow(e)) { noteCarouselMove(); return; }
      lastKeyAt = performance.now();
    }, { capture: true, passive: true });
  } catch (e) {}

  function recentGesture() {
    const now = performance.now();
    return now - lastPointerAt < GESTURE_WINDOW_MS || now - lastKeyAt < GESTURE_WINDOW_MS;
  }

  // Hosts where no video ever plays, not even on a tap (user request
  // 2026-11-25, x.com on iPhone: opening a post started its video and the
  // reply videos via the SPA rule below, and an accidental tap on a video is
  // no more welcome). The per-site toggle in the popup still lifts it
  // (siteAllowed). Keep in step with MW_NO_PLAY_HOSTS in main-world-patch.js.
  const NO_PLAY_HOSTS = ['x.com', 'twitter.com'];
  const noPlayHost = (() => {
    try {
      const h = location.hostname.replace(/\.$/, '');
      return NO_PLAY_HOSTS.some((d) => h === d || h.endsWith('.' + d));
    } catch (e) { return false; }
  })();
  // Whether the play/loadstart listeners pause. Before storage resolves this
  // is normally off (init()'s first scanAll covers that window), but on a
  // no-play host it fails closed: a cold load of an x.com post must not play
  // a single frame while storage.local.get is still out.
  function videoPauseOn() {
    return initialized ? (enabled && !siteAllowed) : noPlayHost;
  }

  function gestureAuthorizesPlay(v) {
    if (noPlayHost) return false;
    const now = performance.now();
    if (now - lastKeyAt < GESTURE_WINDOW_MS) return true;
    if (now - lastPointerAt >= GESTURE_WINDOW_MS) return false;
    let r = null;
    try { r = v.getBoundingClientRect(); } catch (e) {}
    if (r && r.width > 0 && r.height > 0) {
      const left = r.left + window.scrollX, top = r.top + window.scrollY;
      if (lastPointerX >= left - CLICK_PAD_PX && lastPointerX <= left + r.width + CLICK_PAD_PX &&
          lastPointerY >= top - CLICK_PAD_PX && lastPointerY <= top + r.height + CLICK_PAD_PX) {
        return true;
      }
    }
    // Click elsewhere, but it NAVIGATED (location.href changed — SPA thumbnail
    // click → watch page) and this video began loading after it: the click
    // caused the playback even though it never touched the player. The href
    // gate matters: infinite feeds (Threads) lazily insert fresh videos while
    // the user scrolls, and without it any click in the previous 2s authorized
    // whichever video the feed inserted next. __stillLoadstartAt is stamped by
    // the loadstart listener below; readyState 0 is its synchronous twin —
    // `src = ...; v.play()` in one task calls play() before the queued
    // loadstart event has fired.
    // A swipe that changed the URL (Instagram's ?img_index=) is paging through
    // a carousel, not opening something: a voided point authorizes nothing.
    if (location.href === lastPointerHref || Number.isNaN(lastPointerX)) return false;
    if (v.__stillLoadstartAt !== undefined && v.__stillLoadstartAt >= lastPointerAt) return true;
    return v.readyState === 0;
  }
  // 'play' doesn't bubble, but capture-phase listeners on document still see
  // it. The 2s window is wide enough for click→play handlers and SPA
  // navigations, narrow enough that scroll-triggered autoplay (wheel/trackpad
  // scrolling fires no pointerdown) stays out.
  //
  // Ungestured play is re-paused HERE, synchronously with the event — not
  // left to the next scan. Scans only fire on childList insertions, so an
  // IntersectionObserver-driven .play() on an already-inserted video (the
  // LinkedIn feed pattern, user report 2026-07-28) produces no mutation and
  // used to run until an unrelated feed mutation finally landed — or forever
  // on an idle page. The mark check below also honors the main-world patch's
  // play() override, which sets data-still-user-play synchronously *before*
  // the play event fires when navigator.userActivation is transiently active.
  document.addEventListener('play', (e) => {
    const v = e.target;
    if (!v || v.tagName !== 'VIDEO') return;
    if (v.dataset.stillVideo === 'blocked') return;
    if (gestureAuthorizesPlay(v)) {
      try { v.setAttribute('data-still-user-play', ''); } catch (err) {}
      return;
    }
    // No recent gesture: script-driven autoplay. videoPauseOn() gates the few
    // ms before storage resolves (except on no-play hosts); enabled and
    // siteAllowed are re-checked live for the mid-page disable case.
    if (!videoPauseOn()) return;
    if (!noPlayHost && v.hasAttribute('data-still-user-play')) return;
    try { v.pause(); } catch (err) {}
  }, true);

  // The user-play exemption covers one playback, not the element for life.
  // YouTube's hover preview reuses a single <video>, swapping src per hover
  // (user report 2026-07-31): with a sticky mark, one gestured play — a click
  // landing near any preview — unlocked every later hover preview for the
  // session. loadstart fires when the element begins loading a new resource;
  // an ungestured one clears the mark, so each new source re-earns it at its
  // play event. Gestured loadstarts keep the mark because click handlers do
  // `src = ...; v.play()` in one task and the loadstart/play event order is
  // unspecified — clearing unconditionally could wipe a just-earned mark.
  // Like 'play', 'loadstart' doesn't bubble but is seen by capture-phase
  // document listeners. MSE players keep one blob src across a watch session
  // (no re-fired loadstart), so quality switches and seeks are unaffected.
  // The pause() below is load-bearing, not belt-and-braces: swapping src on a
  // playing element does NOT set .paused back to true — the new resource
  // resumes with no paused→playing transition, so no 'play' event ever fires
  // and the re-pause listener above never sees it. loadstart is the only
  // signal for that continuation.
  document.addEventListener('loadstart', (e) => {
    const v = e.target;
    if (!v || v.tagName !== 'VIDEO') return;
    // Stamp before any early return: gestureAuthorizesPlay's SPA rule needs
    // the load time of gestured loads too.
    try { v.__stillLoadstartAt = performance.now(); } catch (err) {}
    if (recentGesture() && !noPlayHost) return;
    try { v.removeAttribute('data-still-user-play'); } catch (err) {}
    if (!videoPauseOn()) return;
    try { v.pause(); } catch (err) {}
  }, true);

  // Move an animated-GIF poster out of `poster` so it can't play. The video
  // then shows as an ordinary paused video (its first frame once loaded).
  // The original URL is kept in data-still-poster.
  function stillPoster(v) {
    try {
      const p = v.getAttribute('poster');
      if (!p || !POSTER_GIF_RE.test(p)) return;
      v.setAttribute('data-still-poster', p);
      v.removeAttribute('poster');
    } catch (e) {}
  }

  function stillPostersIn(root) {
    try { root.querySelectorAll('video[poster]').forEach(stillPoster); } catch (e) {}
  }

  function handleVideo(v) {
    stillPoster(v);
    if (noPlayHost || !v.hasAttribute('data-still-user-play')) {
      try { v.pause(); } catch (e) {}
    }
    if (isVideoPreviewToBlock(v)) blockVideoPreview(v);
  }

  function pauseVideos() {
    document.querySelectorAll('video').forEach(handleVideo);
  }

  // --- Scanning ---

  // Canvas freezes are applied by main-world-patch.js; count them on the badge
  // here (the main world can't reach extension APIs). The attribute-mutation
  // branch of the observer catches freezes that happen live; this sweep
  // catches ones that landed before the observer started (the main-world
  // patch can freeze within a few frames, while our observer waits on the
  // async storage read) or while the canvas was detached from the DOM.
  function countFrozenCanvases() {
    document.querySelectorAll(
      'canvas[data-still-canvas="frozen"], canvas[data-still-canvas="frozen-worker"]'
    ).forEach((c) => {
      if (!c.__stillCounted) {
        c.__stillCounted = true;
        sendMsg({ type: 'imageFrozen' });
      }
    });
  }

  function scanAll() {
    scheduleShadowWalk();
    document.querySelectorAll('img').forEach(processImage);
    scanBackgroundImages();
    killSVGAnimations();
    pauseVideos();
    countFrozenCanvases();
    // Also re-run cancelAnimations on every scan so late-arriving animations
    // (async-loaded widgets like Fidelity's SVG pie chart that kicks in after
    // the data finishes loading — well past DOMContentLoaded) get caught as
    // soon as the MutationObserver notices the SVG being injected.
    cancelAnimations();
  }

  // --- Scroll-linked custom-property animation pinning ---
  // Pattern (gothamist.com article reading-progress bar): page JS rewrites a
  // CSS custom property in an element's inline `style` on every scroll event,
  // and a stylesheet consumes it via var() — Gothamist's Nuxt build writes
  // `--v4fda71aa: N%` (Vue v-bind() in <style>) into the fixed article header,
  // feeding a linear-gradient that sweeps solid black across the top 68px of
  // the viewport as you scroll. No Animation object (cancelAnimations can't
  // see it), nothing transitions (duration-zeroing is moot), no rAF loop, no
  // geometry attribute writes (SVG settling detector doesn't apply) — the
  // motion lives entirely in repeated inline style attribute writes.
  //
  // Detection: a SUSTAINED run of inline-style writes whose only effect is
  // changing custom properties (`--*`). Ordinary style writes (tooltip
  // positioning, show/hide, measurement) touch real properties and never
  // qualify; a theme switch rewrites custom props but lands in one or two
  // writes, under the run threshold. Once a run qualifies, the element's
  // custom properties are PINNED: current values recorded, and every later
  // write that changes one is reverted from this isolated world. Observer
  // callbacks run before paint, so reverts are invisible — the page's writes
  // simply stop reaching the screen (same before-paint trick as the
  // data-still-off defense). Pinning, not hiding: the element (a page header)
  // is legitimate UI; only its per-scroll repaint fuel is frozen.

  const STYLE_PIN_THRESHOLD = 4;   // distinct-frame custom-prop writes => pin
  const STYLE_FRAME_GAP_MS = 5;    // writes closer than this are one frame
  const STYLE_RUN_RESET_MS = 1500; // silence longer than this starts a new run
                                   // (long enough to bridge discrete mouse-
                                   // wheel clicks, short enough that isolated
                                   // writes minutes apart never accumulate)

  const styleSnaps = new WeakMap(); // el -> Map(prop -> value) last observed
  const styleRuns = new WeakMap();  // el -> { frames, lastWrite }
  const stylePins = new WeakMap();  // el -> Map(customProp -> [value, priority])

  // Map(prop -> value) in CSSOM longhand form. `!important` priorities ride
  // along on a `prio` side-map (only for the props that have one) so a held or
  // restored value keeps its importance.
  function snapshotDecl(s) {
    const m = new Map();
    m.prio = null;
    for (let i = 0; i < s.length; i++) {
      const p = s[i];
      m.set(p, s.getPropertyValue(p));
      if (s.getPropertyPriority(p)) {
        if (!m.prio) m.prio = new Map();
        m.prio.set(p, 'important');
      }
    }
    return m;
  }
  function snapshotStyle(el) { return snapshotDecl(el.style); }
  function prioOf(snap, p) { return (snap && snap.prio && snap.prio.get(p)) || ''; }

  // The observer hands us the style attribute as it was BEFORE the write.
  // Seeding the first observation from that is what lets a run be rewound to
  // the element's true resting state rather than to the animation's own first
  // frame — without it the first frame is painted and never taken back.
  //
  // It is parsed through a detached element's CSSOM, NOT by splitting the
  // string: the live snapshot enumerates longhands (`margin: 0 auto` reads back
  // as margin-top/right/bottom/left, `inset: 0` as top/right/bottom/left), so a
  // string-split `prev` holding the shorthand diffed every longhand as
  // "changed", pulled margin-left / top / left into the motion run with an
  // empty pre-run value, and withholding then REMOVED them — a centered element
  // jumped left, an `inset:0` overlay collapsed to 0x0. (cssText, not
  // setAttribute: the CSSOM setter is not subject to the page's style-src CSP.)
  let styleScratch = null;
  function parseStyleString(str) {
    if (!str) return snapshotDecl({ length: 0 });
    try {
      if (!styleScratch) styleScratch = document.createElement('div');
      styleScratch.style.cssText = str;
      const m = snapshotDecl(styleScratch.style);
      styleScratch.style.cssText = '';
      return m;
    } catch (e) { return snapshotDecl({ length: 0 }); }
  }

  function handleStyleMutation(el, oldValue) {
    if (!enabled || siteAllowed) return;
    const cur = snapshotStyle(el);
    const prev = styleSnaps.get(el) || (oldValue !== undefined ? parseStyleString(oldValue) : undefined);
    styleSnaps.set(el, cur);
    if (!prev) return;
    const changed = [];
    for (const [p, v] of cur) if (prev.get(p) !== v) changed.push(p);
    for (const p of prev.keys()) if (!cur.has(p)) changed.push(p);
    const motionRun = motionRuns.get(el);
    if (motionRun && motionRun.withholding) {
      // An empty diff is meaningful here: it means the page rewrote exactly
      // what we were already holding. The run still needs the write.
      handleMotionMutation(el, cur, prev, changed);
      return;
    }
    if (!changed.length) return;
    if (!changed.every((p) => p.startsWith('--'))) {
      // A real style property moved too — this is not the var()-feed pattern,
      // so the custom-property pinner does not apply. Reset any run of its in
      // progress and hand the write to the JS-motion detector below, which is
      // the path that catches rAF animation libraries.
      styleRuns.delete(el);
      handleMotionMutation(el, cur, prev, changed);
      return;
    }

    const pins = stylePins.get(el);
    if (pins) {
      // Pinned: revert each changed custom prop to its pinned value. A custom
      // prop first appearing after the pin gets pinned at its initial value
      // (the page introducing new per-scroll vars post-pin shouldn't reopen
      // the motion channel).
      for (const p of changed) {
        if (!pins.has(p)) {
          pins.set(p, [el.style.getPropertyValue(p), el.style.getPropertyPriority(p)]);
          continue;
        }
        const [v, prio] = pins.get(p);
        try {
          if (v) el.style.setProperty(p, v, prio);
          else el.style.removeProperty(p);
        } catch (e) {}
      }
      // Re-snapshot post-revert so our own write diffs as a no-op next round.
      styleSnaps.set(el, snapshotStyle(el));
      return;
    }

    const t = performance.now();
    let run = styleRuns.get(el);
    if (!run) { run = { frames: 0, lastWrite: 0 }; styleRuns.set(el, run); }
    if (run.lastWrite && t - run.lastWrite > STYLE_RUN_RESET_MS) run.frames = 0;
    if (!run.lastWrite || t - run.lastWrite > STYLE_FRAME_GAP_MS) run.frames++;
    run.lastWrite = t;
    if (run.frames >= STYLE_PIN_THRESHOLD) {
      const pinned = new Map();
      for (const [p] of cur) {
        if (p.startsWith('--')) {
          pinned.set(p, [el.style.getPropertyValue(p), el.style.getPropertyPriority(p)]);
        }
      }
      stylePins.set(el, pinned);
      styleRuns.delete(el);
      // Marker is cosmetic + how unpinAllStyles finds pinned elements (no
      // strong element Set — the canvas patch's SPA-leak lesson).
      try { el.setAttribute('data-still-style', 'pinned'); } catch (e) {}
    }
  }

  // --- JS-driven motion (rAF animation libraries) ---
  // User report 2026-08-27: claude.com/product/claude-science "begins to have
  // horrible animations" as you scroll. It is Webflow + GSAP/ScrollTrigger,
  // and the extension had NO effect on it whatsoever (residual motion after
  // the wheel stopped: 2041 rendered states with Still, 2096 without).
  //
  // GSAP and every library like it animate by writing inline `transform` /
  // `opacity` / `filter` on the element every animation frame. That makes the
  // motion invisible to all of the defenses above: `document.getAnimations()`
  // returns nothing (no CSS animation, no WAAPI), nothing transitions (so
  // duration-zeroing is moot), and the custom-property pinner right above
  // deliberately ignores it — it only fires when EVERY changed property is a
  // `--*` var, and these writes touch real properties.
  //
  // Strategy is the one main-world-patch.js already uses for timer-driven
  // scrollLeft runs: detect a sustained RUN of writes, rewind the frames that
  // already landed, WITHHOLD the rest so nothing paints, and apply the final
  // value in one step once the writes stop. The element arrives where the page
  // intended, having moved once instead of sixty times — a hop, not a glide.
  // A run that never settles (an infinite loop animation) simply stays frozen.
  //
  // Withholding rather than pinning is what makes this safe for reveal
  // animations: a fade-up tween ends at the element's resting state, so
  // "apply the final value on settle" reveals the content properly. Pinning
  // mid-tween would strand it half-transparent and offset.

  const MOTION_RUN_THRESHOLD = 3;   // distinct-frame writes => it's animating
  // A run used to be recognised only after MOTION_RUN_THRESHOLD frames had
  // PAINTED: the element moved two or three small steps, snapped back, then
  // jumped to the end. Brief, but it is motion, and it happened at the start
  // of every first-time script animation (every zoom-in entrance, every
  // accordion). Now the very first motion write is held PROVISIONALLY: if no
  // run develops within this window the value simply lands (a one-off style
  // change arrives ~50ms late, which is delay, not motion); if one does, not a
  // single intermediate frame was ever rendered. Longer than two 30fps frames
  // so a slow rAF loop confirms before the window closes.
  const MOTION_PROVISIONAL_MS = 50;
  const MOTION_FRAME_GAP_MS = 5;    // writes closer than this are one frame (a
                                    // tooltip positioner's three microtask-
                                    // separated writes are not an animation)
  const MOTION_SETTLE_MS = 120;     // quiet period that ends a withheld run
  const MOTION_SETTLE_MAX_MS = 1000;
  const MOTION_RUN_RESET_MS = 400;  // silence longer than this starts a new run
  const USER_SCROLL_MS = 150;       // see selfAnimators below
  const DRAG_MOVE_MS = 150;         // pointer must have moved this recently
  const STARVE_FRAMES = 5;          // identical page writes while withheld =>
                                    // the page is reading our held value back

  // Properties whose repeated rewriting is what the user perceives as motion.
  // Deliberately not exhaustive over all of CSS: a run has to move, fade,
  // blur or reshape something to qualify. These are matched against CSSOM
  // enumeration, which yields LONGHANDS — hence background-position-x/-y (the
  // shorthand name alone never matched, so JS sprite tickers ran unblocked).
  const MOTION_PROPS = new Set([
    'transform', 'translate', 'rotate', 'scale', 'perspective',
    'transform-origin', 'opacity', 'filter', 'backdrop-filter',
    'clip-path', 'mask-position', 'background-position',
    'background-position-x', 'background-position-y', 'background-size',
    'object-position', 'stroke-dashoffset', 'stroke-dasharray',
    'left', 'top', 'right', 'bottom', 'width', 'height',
    'margin-left', 'margin-top', 'margin-right', 'margin-bottom',
  ]);

  // Cheap pre-filter so the observer can skip the snapshot/diff for style
  // writes that cannot possibly be motion (display toggles, colour swaps).
  const MOTION_PROP_RE = /transform|translate|rotate|scale|perspective|opacity|filter|clip-path|mask-position|background-position|background-size|object-position|stroke-dash|left|top|right|bottom|width|height|margin/;

  const motionRuns = new WeakMap();  // el -> run state
  const selfAnimators = new WeakSet();
  // Elements whose animation READS ITS OWN INLINE STYLE BACK each step
  // (`el.style.left = parseFloat(el.style.left) + 10 + 'px'`). Withholding by
  // rewriting the inline value feeds such a loop our held value forever: it
  // never advances and never reaches its end condition — a hand-rolled
  // accordion never opens. For these the LOOK is held instead of the value: an
  // `!important` stylesheet rule keyed by a data attribute pins what is
  // rendered, while the inline style keeps whatever the page writes, so the
  // loop reads its own numbers, runs to completion unseen, and the element
  // pops to its destination when the writes stop. A loop that never ends (a
  // marquee) simply stays frozen. motionExempt is only the fallback for
  // elements a document-level rule cannot reach (inside a shadow root).
  const motionExempt = new WeakSet();
  const readBackSteppers = new WeakSet();
  let holdSeq = 0, holdStyleEl = null;
  const holdRules = new Map(); // hold id -> rule text
  function renderHoldRules() {
    try {
      if (!holdStyleEl || !holdStyleEl.isConnected) {
        holdStyleEl = document.createElement('style');
        holdStyleEl.id = '__still-hold';
        (document.head || document.documentElement).appendChild(holdStyleEl);
      }
      holdStyleEl.textContent = [...holdRules.values()].join('\n');
    } catch (e) {}
  }
  function writeHoldRule(id, decls) {
    const parts = [];
    for (const [p, v] of decls) parts.push(p + ': ' + v + ' !important');
    holdRules.set(id, '[data-still-hold="' + id + '"] { ' + parts.join('; ') + '; }');
    renderHoldRules();
  }
  // Switch a run from "revert the inline value" to "pin the rendered look".
  // `cur` is the page's own latest inline state, which is handed back to it.
  function beginCssHold(el, run, cur) {
    try {
      if (el.getRootNode() !== document) return false;
      // Inline currently shows the page's newest frame — also when the run is
      // already being withheld, because this is called before this round's
      // revert (measuring without reverting pinned the FIRST STEP, not the
      // start). Put the held look in place for a moment so it can be measured;
      // never painted: this all happens inside one observer callback.
      for (const p of run.props) {
        const held = heldValueFor(run, p);
        if (held && held[0]) el.style.setProperty(p, held[0], held[1]);
        else el.style.removeProperty(p);
      }
      const cs = getComputedStyle(el);
      const decls = new Map();
      for (const p of run.props) {
        const v = cs.getPropertyValue(p);
        if (v) decls.set(p, v);
      }
      if (!decls.size) return false;
      const id = String(++holdSeq);
      run.holdDecls = decls;
      writeHoldRule(id, decls);
      el.setAttribute('data-still-hold', id);
      el.setAttribute('data-still-motion', 'held');
      // Give the page its own values back: from here on it reads what it wrote.
      for (const p of run.props) {
        const v = cur.get(p) || '';
        if (v) el.style.setProperty(p, v, prioOf(cur, p));
        else el.style.removeProperty(p);
      }
      run.cssHold = id;
      run.withholding = false;
      run.echo = null;
      readBackSteppers.add(el);
      selfAnimators.add(el);
      styleSnaps.set(el, snapshotStyle(el));
      return true;
    } catch (e) { return false; }
  }
  function endCssHold(el, run) {
    try {
      holdRules.delete(run.cssHold);
      renderHoldRules();
      if (el.getAttribute('data-still-hold') === run.cssHold) el.removeAttribute('data-still-hold');
      el.removeAttribute('data-still-motion');
    } catch (e) {}
    run.cssHold = null;
  }

  // A page that repositions elements *in response to* scrolling — a virtualized
  // list (react-window and friends write `transform: translateY()` on rows as
  // you scroll), a JS sticky header, a 1:1 parallax layer — writes these same
  // properties every frame. Withholding those would leave rows stranded and
  // blanks on screen: the list would look broken, not calm. So while the page
  // is actually scrolling, writes pass through untouched.
  //
  // "Scrolling" is read from `scroll` events, not just the input events that
  // can cause them. wheel/touchmove alone miss everything that scrolls without
  // them: iOS momentum after the finger lifts (the longest part of a flick),
  // Space / PageDown / arrow keys, find-in-page, scrollbar drags. Rows written
  // during those were counted as self-clocked motion, rewound mid-flick and
  // then marked self-animators, which froze them on every later scroll too.
  // A scroll inside an inner scroller only exempts that scroller's contents.
  //
  // Decorative animation gives itself away by outliving the scroll: a
  // ScrollTrigger `scrub` with smoothing keeps drifting for seconds after the
  // page stops moving, a reveal tween runs on its own timeline, a loop never
  // stops at all. An element whose run is still going once scrolling has gone
  // quiet has proved it animates on its own clock, and is added to
  // `selfAnimators` — from then on it is withheld unconditionally, including
  // mid-scroll. So the first scroll through a page teaches the extension which
  // elements to still, and a virtualized list never earns the mark.
  let lastUserScrollAt = -Infinity;
  let innerScrolls = [];             // [{ node, at }] recent non-document scrollers
  function noteScroll(e) {
    const now = performance.now();
    const t = e && e.target;
    if (!t || e.type !== 'scroll' || t === document || t === window ||
        t === document.documentElement || t === document.body ||
        t === document.scrollingElement) {
      lastUserScrollAt = now;
      return;
    }
    for (const s of innerScrolls) if (s.node === t) { s.at = now; return; }
    if (innerScrolls.length > 8) innerScrolls.shift();
    innerScrolls.push({ node: t, at: now });
  }
  ['wheel', 'touchmove', 'scroll'].forEach((t) => {
    try {
      // window-capture runs before any page listener for a document scroll.
      window.addEventListener(t, noteScroll, { capture: true, passive: true });
    } catch (e) {}
  });
  // What still passes through while the page scrolls is PLACEMENT, not motion.
  // A virtualized list repositions its rows (or the wrapper around them) with
  // these same style writes, but always together with content being swapped
  // in and out: rows mount and unmount, or a recycled row gets new cells.
  // Withholding that leaves the new content at the old offset — rows strand
  // and jump, i.e. Still would CREATE motion. Scroll-linked decoration
  // (parallax, reveal-on-scroll scrubs, JS sticky headers, fade/scale tied to
  // scroll position) rewrites style on an element whose content is not
  // changing at all, and that is withheld like any other animation: it holds
  // while the page scrolls and lands once when the scrolling stops.
  // The signature is DOM churn at or inside the element, stamped by the style
  // observer from the childList / characterData records of the same batches.
  const PLACEMENT_CHURN_MS = 250;
  const CHURN_ANCESTORS = 6;
  const domChurnAt = new WeakMap();
  function stampChurn(node, now) {
    for (let i = 0, n = node; n && i <= CHURN_ANCESTORS; i++, n = n.parentNode) domChurnAt.set(n, now);
  }
  function isPlacementWrite(el, now) {
    const t = domChurnAt.get(el);
    return t !== undefined && now - t < PLACEMENT_CHURN_MS;
  }

  function isScrollingFor(el, now) {
    if (now - lastUserScrollAt < USER_SCROLL_MS) return true;
    if (!innerScrolls.length) return false;
    innerScrolls = innerScrolls.filter((s) => now - s.at < USER_SCROLL_MS);
    for (const s of innerScrolls) {
      try { if (s.node.contains(el)) return true; } catch (e) {}
    }
    return false;
  }

  // A drag writes transform every frame and must stay live, or the page feels
  // broken under the user's own finger. Only an actual drag counts: primary
  // button, and the pointer has MOVED in the last DRAG_MOVE_MS — a bare
  // press-and-hold used to release every withheld loop on the page, and the
  // latch could stick (a right-click's pointerup goes to the context menu, not
  // the page), silently disabling withholding until the next full click.
  let pointerDown = false, pointerDownAt = -Infinity, pointerMovedAt = -Infinity;
  const pointerReset = () => { pointerDown = false; };
  try {
    document.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || e.isPrimary === false) return;
      pointerDown = true;
      pointerDownAt = performance.now();
      pointerMovedAt = -Infinity;
    }, { capture: true, passive: true });
    document.addEventListener('pointermove', () => {
      if (pointerDown) pointerMovedAt = performance.now();
    }, { capture: true, passive: true });
    ['pointerup', 'pointercancel', 'contextmenu', 'dragend'].forEach((t) => {
      document.addEventListener(t, pointerReset, { capture: true, passive: true });
    });
    document.addEventListener('visibilitychange', pointerReset, { capture: true });
    window.addEventListener('blur', pointerReset, { capture: true });
  } catch (e) {}
  function isDragging(now) {
    return pointerDown && now - pointerMovedAt < DRAG_MOVE_MS;
  }

  function motionPropsIn(changed) {
    const out = [];
    for (const p of changed) if (MOTION_PROPS.has(p)) out.push(p);
    return out;
  }

  // Numeric comparison of two CSS values of the same shape
  // (`translateX(1.8px)` vs `translateX(0px)`): the largest difference between
  // corresponding numbers, or Infinity when the shapes differ.
  const NUM_RE = /-?\d*\.?\d+(?:e[-+]?\d+)?/gi;
  function valueDistance(a, b) {
    if (a === b) return 0;
    if (!a || !b || a.replace(NUM_RE, '#') !== b.replace(NUM_RE, '#')) return Infinity;
    const x = a.match(NUM_RE) || [], y = b.match(NUM_RE) || [];
    let d = 0;
    for (let i = 0; i < x.length; i++) d = Math.max(d, Math.abs(Number(x[i]) - Number(y[i])));
    return d;
  }

  // Apply the values the run ended on: its destination, in a single step.
  function landMotionRun(el, run) {
    motionRuns.delete(el);
    if (run.timer) { clearTimeout(run.timer); run.timer = null; }
    if (run.cssHold) {
      // The inline style already IS the destination; dropping the rule shows it.
      endCssHold(el, run);
      styleSnaps.set(el, snapshotStyle(el));
      return;
    }
    if (!run.withholding) return;
    try {
      for (const [p, [v, prio]] of run.virtual) {
        // Return-to-rest (shake, pulse, bounce back to where it started): the
        // page's LAST write equals the value we are holding, so it changes
        // nothing, produces no mutation record, and never reaches `virtual` —
        // which still holds the penultimate frame (translateX(0.1px),
        // scale(1.01)). If the run ended within about one of its own steps of
        // the held value, the held value IS the destination (an oscillating
        // decay approaches rest from both sides, so "converging" is not
        // required — only closeness relative to the step size).
        const heldNow = el.style.getPropertyValue(p);
        const before = run.virtualPrev.get(p);
        if (heldNow && v && before !== undefined && heldNow !== v) {
          const step = valueDistance(before, v);
          const toHeld = valueDistance(v, heldNow);
          if (step !== Infinity && toHeld <= step * 1.5) continue;
        }
        if (v) el.style.setProperty(p, v, prio);
        else el.style.removeProperty(p);
      }
      el.removeAttribute('data-still-motion');
    } catch (e) {}
    styleSnaps.set(el, snapshotStyle(el));
  }

  // The page took its inline motion values away again. That is the END of a
  // move, never a frame of one, so it is let through at once instead of being
  // held like a first write. Holding it broke every carousel that slides with
  // a transform and then hands over to the scroll position (Instagram's
  // PolarisHSnapScroll: `transform = ''; scrollLeft = target` in one task):
  // the old transform stayed on top of the new scroll offset for 50ms, so the
  // strip jumped one picture too far and then back (user report 2026-12-31;
  // measured on instagram.com as -920 → -1840 → -920).
  // The run lives on as a frame counter, so something that switches a value on
  // and off over and over is still recognised and held.
  function acceptCleared(el, run, cur, now) {
    if (now - run.lastFrameAt >= MOTION_FRAME_GAP_MS) {
      if (run.lastFrameAt !== -Infinity) run.gap = now - run.lastFrameAt;
      run.lastFrameAt = now;
      run.frames++;
    }
    run.lastAt = now;
    run.withholding = false; run.provisional = false;
    run.echo = null; run.clearedAt = undefined;
    run.virtual.clear(); run.virtualPrev.clear();
    setPreRun(run, cur);
    try { el.removeAttribute('data-still-motion'); } catch (e) {}
    armMotionSettle(el, run);
  }
  // The same hand-over while we are holding "no inline value": the page's
  // clear then changes nothing we can see, except that its `transition` goes
  // too. On its own that is ambiguous (a page may drop only the transition),
  // so it counts only if a scroller around the element moved along with it.
  function clearedByScroll(el, run) {
    if (run.clearedAt === undefined) return false;
    return innerScrolls.some((s) => {
      try { return s.at >= run.clearedAt && s.at - run.clearedAt < 100 && s.node.contains(el); }
      catch (e) { return false; }
    });
  }
  function settleIfCleared(el, run) {
    if (motionRuns.get(el) !== run || !run.withholding || !clearedByScroll(el, run)) return false;
    acceptCleared(el, run, snapshotStyle(el), performance.now());
    return true;
  }

  // A provisional hold that no run grew out of: apply what the page asked for
  // and keep the run alive, un-withheld, as a frame COUNTER for
  // MOTION_RUN_RESET_MS — a slow ticker (one write every 150ms) still has to
  // be able to add up to a run across several of these.
  function landProvisional(el, run) {
    run.timer = null;
    if (motionRuns.get(el) !== run || !run.provisional) return;
    if (settleIfCleared(el, run)) return;
    if (isScrollingFor(el, performance.now())) { armMotionSettle(el, run); return; } // still scrolling: keep holding
    try {
      for (const [p, [v, prio]] of run.virtual) {
        if (v) el.style.setProperty(p, v, prio);
        else el.style.removeProperty(p);
      }
      el.removeAttribute('data-still-motion');
    } catch (e) {}
    run.provisional = false;
    run.withholding = false;
    run.echo = null;
    const landed = snapshotStyle(el);
    styleSnaps.set(el, landed);
    setPreRun(run, landed);         // this state painted: the new rewind point
    run.virtual.clear(); run.virtualPrev.clear();
    run.timer = setTimeout(() => { if (motionRuns.get(el) === run && !run.withholding) motionRuns.delete(el); }, MOTION_RUN_RESET_MS);
  }

  function armMotionSettle(el, run) {
    if (run.timer) clearTimeout(run.timer);
    // A withheld run ends after a quiet period scaled to its own cadence: a
    // 150ms sprite ticker must not "settle" between two of its ticks, or it is
    // landed and re-detected forever and every frame still shows. A run that
    // is only being counted lives for MOTION_RUN_RESET_MS, so a slow stepper
    // can accumulate frames at all (it used to be torn down at 120ms, which
    // left MOTION_RUN_RESET_MS dead and anything under ~8fps undetected).
    if (run.provisional) {
      // While the page is scrolling the window stays open until the scrolling
      // stops: scroll-linked decoration often writes once per scroll EVENT
      // (a wheel notch every ~60ms), which would otherwise land between
      // writes and show every step.
      const ms = isScrollingFor(el, performance.now()) ? USER_SCROLL_MS + 20 : MOTION_PROVISIONAL_MS;
      run.timer = setTimeout(() => { landProvisional(el, run); }, ms);
      return;
    }
    const ms = (run.withholding || run.cssHold)
      ? Math.min(MOTION_SETTLE_MAX_MS, Math.max(MOTION_SETTLE_MS, run.gap * 2.5))
      : MOTION_RUN_RESET_MS;
    run.timer = setTimeout(() => { landMotionRun(el, run); }, ms);
  }

  // Opacity gets a rescue rule, because withholding it naively is the one way
  // this mechanism could hide content the user came to read: a reveal tween
  // starts the element at opacity 0, so "hold the pre-run value" would keep it
  // invisible for as long as the run lasts — forever, for a run that never
  // settles.
  //
  // So: a run that starts already-opaque is held where it was, which freezes a
  // pulsing glow at full and keeps a fade-out visible until its true final
  // value lands on settle. A run that starts transparent is one that was on
  // its way IN, and is held at 1 — the content simply appears, at once,
  // instead of fading. Either way the settle applies the page's real
  // destination, so a tween that genuinely ends part-transparent still gets
  // there.
  //
  // The rescue waits OPACITY_RESCUE_MS, though. Applied at once, an entrance
  // that fades AND scales in ("text zooms into place") showed the text
  // immediately at its small starting scale and then jumped it to full size
  // when the run settled — a visible zoom in one hop. Almost every entrance is
  // over well inside this window, so the element stays hidden and then simply
  // appears in its final state; only a run still going after it (a loop) gets
  // the rescue, which is the case it exists for.
  const OPAQUE_ENOUGH = 0.9;
  const OPACITY_RESCUE_MS = 2000;

  function heldValueFor(run, prop) {
    const pre = run.preRun.get(prop);
    if (prop !== 'opacity') return pre;
    const n = pre && pre[0] !== '' ? parseFloat(pre[0]) : NaN;
    if (isNaN(n) || n >= OPAQUE_ENOUGH) return pre;
    if (performance.now() - run.startedAt < OPACITY_RESCUE_MS) return pre;
    return ['1', ''];
  }

  function newMotionRun(el, base, moving, now) {
    const old = motionRuns.get(el);
    if (old && old.timer) { clearTimeout(old.timer); old.timer = null; }
    const run = {
      frames: 0, lastAt: now, lastFrameAt: -Infinity, startedAt: now, gap: 0,
      withholding: false, timer: null, scrollFed: false,
      preRun: new Map(), virtual: new Map(), virtualPrev: new Map(),
      props: new Set(moving), starve: 0, starveKey: null,
    };
    setPreRun(run, base);
    motionRuns.set(el, run);
    return run;
  }
  // `base` is a snapshot of a state that was PAINTED: what we rewind to / hold.
  function setPreRun(run, base) {
    run.preRun.clear();
    for (const p of MOTION_PROPS) {
      if (base.has(p)) run.preRun.set(p, [base.get(p) || '', prioOf(base, p)]);
    }
  }

  function handleMotionMutation(el, cur, prev, changed) {
    if (motionExempt.has(el)) return false;
    const moving = motionPropsIn(changed);
    let run = motionRuns.get(el);
    const now = performance.now();
    if (run && run.cssHold) {
      // Look pinned by stylesheet: the page's writes stay in the inline style
      // untouched. Only keep the cadence, so the hold ends when they stop.
      if (now - run.lastFrameAt >= MOTION_FRAME_GAP_MS) {
        if (run.lastFrameAt !== -Infinity) run.gap = now - run.lastFrameAt;
        run.lastFrameAt = now;
      }
      run.lastAt = now;
      // Same rescue as heldValueFor: a loop still running after the window
      // must not keep content pinned invisible.
      const op = run.holdDecls && run.holdDecls.get('opacity');
      if (op !== undefined && parseFloat(op) < OPAQUE_ENOUGH && now - run.startedAt >= OPACITY_RESCUE_MS) {
        run.holdDecls.set('opacity', '1');
        writeHoldRule(run.cssHold, run.holdDecls);
      }
      armMotionSettle(el, run);
      return false;
    }
    const withholding = !!(run && run.withholding);
    if (!withholding && !moving.length) { motionRuns.delete(el); return false; }
    const isCleared = (p) => !cur.get(p);
    if (run && moving.length) run.clearedAt = undefined;
    if (moving.length && moving.every(isCleared) && (!run || [...run.props].every(isCleared))) {
      if (!run || now - run.lastAt > MOTION_RUN_RESET_MS) run = newMotionRun(el, cur, moving, now);
      acceptCleared(el, run, cur, now);
      return false;
    }
    if (withholding && !moving.length && [...run.props].every(isCleared) &&
        changed.some((p) => p.startsWith('transition') && isCleared(p))) {
      run.clearedAt = now;
      setTimeout(() => settleIfCleared(el, run), 40);
    }
    // The user is dragging. Hand the element straight back, at the position
    // the page last asked for, or it sticks under their finger. A run that was
    // already being withheld BEFORE the press is not the thing being dragged —
    // a selection drag must not un-freeze every loop on the page.
    if (isDragging(now) && !(withholding && !run.provisional && run.startedAt < pointerDownAt)) {
      if (run) {
        // Land at what the page is asking for NOW, not at the last value the
        // run recorded — this write has not been folded into it yet.
        for (const p of run.props) run.virtual.set(p, [cur.get(p) || '', prioOf(cur, p)]);
        run.virtualPrev.clear();
        landMotionRun(el, run);
      }
      motionRuns.delete(el);
      return false;
    }

    // A known read-back stepper starting a new run (the accordion closing
    // again): pin the look from its very first write — nothing paints.
    if (!withholding && moving.length && readBackSteppers.has(el) &&
        (!run || now - run.lastAt > MOTION_RUN_RESET_MS)) {
      const fresh = newMotionRun(el, prev, moving, now);
      fresh.lastFrameAt = now;
      if (beginCssHold(el, fresh, cur)) { armMotionSettle(el, fresh); return false; }
      motionRuns.delete(el);
    }

    // Placement writes made while scrolling pass through (see isPlacementWrite)
    // unless the element is a known self-animator. They are PAINTED, so they must neither count toward
    // the run nor leave the rewind point behind: counting them, with a pre-run
    // state captured before the scroll began, snapped a scrubbed element back
    // by the whole scroll distance the moment scrolling stopped, then hopped it
    // forward again. Keep a fresh, zero-frame run whose rewind point is "now".
    if (!withholding && !selfAnimators.has(el) && isScrollingFor(el, now) && isPlacementWrite(el, now)) {
      if (run) {
        // Reuse (this path runs per row per frame in a virtualized list).
        run.frames = 0; run.lastFrameAt = -Infinity; run.lastAt = now;
        run.startedAt = now; run.gap = 0;
        run.virtual.clear(); run.virtualPrev.clear();
        for (const p of moving) run.props.add(p);
        setPreRun(run, cur);
      } else {
        run = newMotionRun(el, cur, moving, now);
      }
      run.scrollFed = true;
      armMotionSettle(el, run);
      return false;
    }

    if (!run || now - run.lastAt > MOTION_RUN_RESET_MS) {
      // First write of a possible run. `prev` is the state before it started —
      // remember it, because that is what we rewind to if a run develops.
      run = newMotionRun(el, prev, moving, now);
    } else if (run.echo) {
      // Our own reverts come back through the observer like any other write.
      // Recording those as the destination would land the element exactly
      // where we were holding it — the animation's first frame — instead of
      // where the page was taking it. An echo is a write that matches every
      // value we last wrote, so it is recognised and dropped here.
      let echo = true;
      for (const [p, v] of run.echo) {
        if ((cur.get(p) || '') !== v) { echo = false; break; }
      }
      if (echo) { armMotionSettle(el, run); return true; }
    }

    const newFrame = now - run.lastFrameAt >= MOTION_FRAME_GAP_MS;
    if (newFrame) {
      if (run.lastFrameAt !== -Infinity) run.gap = now - run.lastFrameAt;
      run.lastFrameAt = now;
      if (!run.withholding || run.provisional) run.frames++;
    }
    run.lastAt = now;
    for (const p of moving) run.props.add(p);

    // Record the destination from the LIVE style, for every property this run
    // touches — not just the ones that differ from last time. While withholding
    // we have written our own held values into the element, so a page write
    // that happens to match one of them produces no diff at all; trusting
    // `changed` here would leave that property's destination a frame stale and
    // land the element in a mix of two frames.
    let key = '';
    for (const p of run.props) {
      const v = cur.get(p) || '';
      const was = run.virtual.get(p);
      if (newFrame && was && was[0] !== v) run.virtualPrev.set(p, was[0]);
      run.virtual.set(p, [v, prioOf(cur, p)]);
      key += p + ':' + v + ';';
    }

    if (run.withholding && newFrame) {
      // Starvation: frame after frame the page writes the SAME values, and
      // they are not the values we hold. A timeline-driven tween never does
      // that; a loop stepping from its own inline style does, because every
      // read returns our held value. Give the element back, permanently.
      let differsFromHeld = false;
      for (const p of run.props) {
        const held = heldValueFor(run, p);
        if ((cur.get(p) || '') !== ((held && held[0]) || '')) { differsFromHeld = true; break; }
      }
      if (differsFromHeld && key === run.starveKey) run.starve++;
      else { run.starve = 0; run.starveKey = key; }
      if (run.starve >= STARVE_FRAMES) {
        // Hold the look by stylesheet and hand the inline values back. Only
        // where a document rule cannot reach (shadow roots) does the element
        // fall back to being left alone — function still beats calm there.
        if (beginCssHold(el, run, cur)) { armMotionSettle(el, run); return false; }
        motionExempt.add(el);
        selfAnimators.delete(el);
        landMotionRun(el, run);
        return false;
      }
    }

    // An element already known to animate on its own clock, or one that has
    // now shown a sustained run, is CONFIRMED: withheld until its writes stop.
    // Anything else is held provisionally from its first write (see
    // MOTION_PROVISIONAL_MS) so that no early frame ever paints. Runs that grew
    // out of scroll-response writes are the exception — those frames are
    // meant to paint, so they still have to show a sustained run first.
    const known = selfAnimators.has(el);
    const confirmed = known || run.frames >= MOTION_RUN_THRESHOLD;
    if (!run.withholding || run.provisional) {
      if (confirmed) {
        // A run that grew out of scroll-response writes holds at the last
        // state that was painted — rewinding further would move it backwards.
        if (run.scrollFed && !known && !run.withholding) setPreRun(run, prev);
        run.withholding = true;
        run.provisional = false;
        // Reaching here means the element was animating while the page was
        // NOT scrolling: it runs on its own clock. Remember that, so the next
        // scroll through this page withholds it from its very first frame
        // rather than letting it glide until the scrolling goes quiet again.
        selfAnimators.add(el);
        try { el.setAttribute('data-still-motion', 'withheld'); } catch (e) {}
      } else if (run.scrollFed) {
        setPreRun(run, cur);  // still counting: this frame paints
      } else if (!run.withholding) {
        run.withholding = true;
        run.provisional = true;
        try { el.setAttribute('data-still-motion', 'provisional'); } catch (e) {}
      }
    }

    if (run.withholding) {
      // Revert to the pre-run values. The observer runs before paint, so these
      // writes never reach the screen — the frames simply do not render. Only
      // motion properties this run itself moved are ever touched.
      try {
        for (const p of run.props) {
          const held = heldValueFor(run, p);
          if (held && held[0]) el.style.setProperty(p, held[0], held[1]);
          else el.style.removeProperty(p);
        }
      } catch (e) {}
      const after = snapshotStyle(el);
      styleSnaps.set(el, after);
      run.echo = new Map();
      for (const p of run.props) run.echo.set(p, after.get(p) || '');
    }
    armMotionSettle(el, run);
    return run.withholding;
  }

  function releaseAllMotion() {
    try {
      document.querySelectorAll('[data-still-motion]').forEach((el) => {
        const run = motionRuns.get(el);
        if (run) landMotionRun(el, run);
        el.removeAttribute('data-still-motion');
        motionRuns.delete(el);
      });
      // No look-hold may outlive a disable, even one whose run was lost.
      document.querySelectorAll('[data-still-hold]').forEach((el) => el.removeAttribute('data-still-hold'));
      if (holdRules.size) { holdRules.clear(); renderHoldRules(); }
    } catch (e) {}
  }

  function unpinAllStyles() {
    releaseAllNumbers(); // before releaseAllMotion, which clears the shared hold rules
    releaseAllClassRuns();
    releaseAllMotion();
    try {
      document.querySelectorAll('[data-still-style="pinned"]').forEach((el) => {
        stylePins.delete(el);
        el.removeAttribute('data-still-style');
      });
    } catch (e) {}
  }

  function observeStyleMutations() {
    // Separate observer from observeMutations: `style` fires on every inline
    // write site-wide (rAF animation libraries write per element per frame),
    // so this path is built to early-out cheaply — the shared observer's
    // attribute handler does tag-specific work we'd have to skip around.
    const observer = new MutationObserver((mutations) => {
      // Stamp DOM churn first, so a style write in the same batch as the
      // content swap that goes with it is recognised as placement.
      let now = 0;
      for (const m of mutations) {
        if (m.type === 'attributes') continue;
        if (!now) now = performance.now();
        stampChurn(m.target, now);
      }
      for (const m of mutations) {
        if (m.type !== 'attributes') continue;
        const el = m.target;
        if (!el || el.nodeType !== Node.ELEMENT_NODE || !el.style) continue;
        // Fast path: skip the snapshot/diff for writes that can be neither
        // the var()-feed pattern nor motion (display toggles, colour swaps).
        // Per-frame transform writers — GSAP, parallax libs, drag handlers —
        // used to be skipped here; they are the JS-motion case and now go
        // through.
        const oldV = m.oldValue || '';
        let newV = '';
        try { newV = el.getAttribute('style') || ''; } catch (e) {}
        if (oldV === newV) continue;
        if (GIF_URL_RE.test(newV) && !GIF_URL_RE.test(oldV)) checkBackgroundsNow([el]);
        else if (bgStills.has(el)) {
          // The page wrote over the still we show, perhaps with another GIF.
          const ours = (bgBlocked.get(el) || []).find((s) => s[0] === 'background-image');
          if (!ours || el.style.getPropertyValue('background-image') !== ours[3]) checkBackgroundsNow([el]);
        }
        const hasVar = oldV.indexOf('--') !== -1 || newV.indexOf('--') !== -1;
        if (!hasVar && !MOTION_PROP_RE.test(oldV) && !MOTION_PROP_RE.test(newV)) continue;
        handleStyleMutation(el, oldV);
      }
    });
    observer.observe(document.documentElement, {
      subtree: true,
      attributes: true,
      attributeFilter: ['style'],
      attributeOldValue: true,
      childList: true,        // churn stamps only (see isPlacementWrite)
      characterData: true,
    });
  }

  // --- Motion made by swapping classes ---
  // CSS-in-JS libraries (Emotion, styled-components) turn a per-frame style
  // into a new CLASS per frame, and step sprites cycle "frame-1", "frame-2"...
  // The inline style never changes, so nothing above sees it. Prompted by
  // tests/motion/find-missed.mts seeing theguardian.com change one element's
  // class 166 times during a single page load.
  //
  // Same contract as handleMotionMutation: hold the look while the run lasts,
  // then go straight to the final state. The look is pinned by a stylesheet
  // rule and the page keeps its classes. A lone class change is usually a
  // state change (menu open, tab active), so nothing is held until a run shows.
  const CLASS_RUN_FRAMES = 3;       // class changes in distinct frames => measure
  const classRuns = new WeakMap();  // el -> run
  let classRuleSweep = null;

  function classMotionLook(el) {
    const cs = getComputedStyle(el), look = new Map();
    // The size of an element with text in it follows the text. That is not
    // motion, and pinning it would clip whatever is written next.
    const sized = !el.textContent.trim();
    for (const p of MOTION_PROPS) {
      if (p === 'transform-origin') continue; // computed from the size
      if (!sized && (p === 'width' || p === 'height')) continue;
      look.set(p, cs.getPropertyValue(p));
    }
    return look;
  }
  function writeClassHold(run) {
    const sel = '[data-still-class-hold="' + run.id + '"]';
    holdRules.set(run.id, sel + sel + sel + ' { ' +
      [...run.held].map(([p, v]) => p + ': ' + v + ' !important').join('; ') + '; }');
  }
  function endClassRun(el, run) {
    clearTimeout(run.timer);
    if (classRuns.get(el) === run) classRuns.delete(el);
    if (!run.held) return;
    // Losing the attribute is what releases it. The dead rule goes with the
    // next render, so a hundred runs ending together do not rewrite the sheet
    // a hundred times.
    el.removeAttribute('data-still-class-hold');
    holdRules.delete(run.id);
    if (!classRuleSweep) classRuleSweep = setTimeout(() => { classRuleSweep = null; renderHoldRules(); }, 0);
  }
  // Every look is read before anything is written: a write between two reads
  // makes the browser restyle the whole page again for each element.
  function handleClassChanges(els) {
    const holds = [];
    for (const el of els) handleClassChange(el, holds);
    if (!holds.length) return;
    for (const [, run] of holds) writeClassHold(run);
    renderHoldRules();
    for (const [el, run] of holds) el.setAttribute('data-still-class-hold', run.id);
  }
  // Adds [el, run] to `holds` when its hold rule has to be written.
  function handleClassChange(el, holds) {
    // <html>/<body> classes are page state; holding those holds the whole page.
    if (!enabled || siteAllowed || !el.style || el === document.documentElement || el === document.body) return;
    const now = performance.now();
    let run = classRuns.get(el);
    // The user's own drag or scroll is what is moving this: let it.
    if (isDragging(now) || (isScrollingFor(el, now) && !(run && run.held))) {
      if (run) endClassRun(el, run);
      return;
    }
    if (!run) {
      run = { frames: 0, lastAt: -Infinity, gap: 0, startedAt: now, look: null, held: null, id: null, timer: null };
      classRuns.set(el, run);
    }
    if (now - run.lastAt < MOTION_FRAME_GAP_MS) return;
    if (run.lastAt > -Infinity) run.gap = now - run.lastAt;
    run.lastAt = now;
    run.frames++;
    if (!run.held && run.frames >= CLASS_RUN_FRAMES) {
      const look = classMotionLook(el);
      if (run.look) {
        // Hold what was last painted, so taking hold is not itself a step.
        const moved = [...look].filter(([p, v]) => run.look.has(p) && run.look.get(p) !== v);
        if (moved.length) {
          run.held = new Map(moved.map(([p]) => [p, run.look.get(p)]));
          run.id = 'class' + (++holdSeq);
          holds.push([el, run]);
        }
      }
      run.look = look;
    } else if (run.held && parseFloat(run.held.get('opacity')) < OPAQUE_ENOUGH && now - run.startedAt >= OPACITY_RESCUE_MS) {
      run.held.set('opacity', '1'); // as heldValueFor: never keep content invisible
      holds.push([el, run]);
    }
    clearTimeout(run.timer);
    run.timer = setTimeout(() => { endClassRun(el, run); }, run.held
      ? Math.min(MOTION_SETTLE_MAX_MS, Math.max(MOTION_SETTLE_MS, run.gap * 2.5)) : MOTION_RUN_RESET_MS);
  }
  function releaseAllClassRuns() {
    document.querySelectorAll('[data-still-class-hold]').forEach((el) => {
      const run = classRuns.get(el);
      if (run) endClassRun(el, run);
      el.removeAttribute('data-still-class-hold');
    });
  }

  // --- Counting numbers ---
  // A stats block that counts up from 0 as it scrolls into view rewrites plain
  // TEXT every frame: no style, animation or image for anything above to see
  // (user report 2026-12-31: clickpay.com ran "$48B+" through 49 values in 2s).
  //
  // Same contract as the motion withholding above: a number that is being
  // rewritten rapidly keeps showing what was last painted, and the newest
  // value lands in one step when the writes stop. The observer runs before
  // paint, so putting the old text back means the intermediate values never
  // reach the screen. The first write is held too, because it is usually the
  // most jarring one (the reset to 0); a lone change therefore just appears
  // NUM_SETTLE_MS late, and a clock ticking once a second looks normal.
  //
  // Numbers that never stop (stopwatch, live price) carry information, so
  // after NUM_LONG_MS they are refreshed once per NUM_REFRESH_MS.
  const NUM_SETTLE_MS = 200;        // quiet period that ends a first/fast run
  const NUM_SETTLE_MAX_MS = 1200;
  const NUM_RESET_MS = 700;         // writes further apart than this are not a run
  const NUM_RUN_CHANGES = 3;        // changes before the quiet period follows the cadence
  const NUM_LONG_MS = 5000;
  const NUM_REFRESH_MS = 1000;
  const NUM_INPUT_MS = 200;         // text changing under the user's own typing/dragging
  const NUM_STARVE_WRITES = 15;     // identical writes => the page reads our held text back
  const NUM_MAX_LEN = 40;
  const NUM_SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'TITLE', 'TEXTAREA', 'OPTION', 'NOSCRIPT']);

  const numGroups = new WeakMap();  // element -> element whose number it is a digit of
  const numRuns = new Map();        // group element -> run; only ever holds live runs
  const numExempt = new WeakSet();
  let numHoldSeq = 0, numObserver = null, numInputAt = -Infinity;

  const hasDigit = (s) => /\d/.test(s);
  const numShape = (s) => s.replace(/[\d.,:\s]+/g, '');
  // "$1,204" -> "$1,205": the same text around different digits.
  function isNumberChange(a, b) {
    return a !== b && a.length <= NUM_MAX_LEN && b.length <= NUM_MAX_LEN &&
      hasDigit(a) && hasDigit(b) && numShape(a) === numShape(b);
  }
  // The one text node holding a number among `nodes`, or null when there is
  // none or several. Looks a little way into small wrappers too, for pages
  // that replace the whole element each step (`innerHTML = '<b>' + n + '</b>'`).
  function numberTextIn(nodes, depth = 2) {
    if (nodes.length > 20) return null;
    let found = null;
    for (const n of nodes) {
      let hit = null;
      if (n.nodeType === Node.TEXT_NODE) hit = hasDigit(n.data) ? n : null;
      else if (depth && n.nodeType === Node.ELEMENT_NODE && !NUM_SKIP_TAGS.has(n.tagName) && n.childNodes.length) {
        if (n.childNodes.length > 3) return null; // too much in here to be one number
        hit = numberTextIn(n.childNodes, depth - 1);
      }
      if (!hit) continue;
      if (found) return null;
      found = hit;
    }
    return found;
  }
  // A number built from one element per digit must land as a whole: the digits
  // stop at different times, so landing each on its own would still flicker.
  function numGroupOf(el, text) {
    let group = numGroups.get(el);
    if (group) return group;
    group = el;
    if (text.trim().length === 1) {
      for (let i = 0, p = el.parentElement; i < 3 && p; i++, p = p.parentElement) {
        const t = p.textContent;
        if (t.length > NUM_MAX_LEN || numShape(t).length > 3) break;
        group = p;
      }
    }
    numGroups.set(el, group);
    return group;
  }

  // For a page that steps from the text it reads back (`el.textContent =
  // +el.textContent + 1`), putting the old text back would stop it forever.
  // Draw the held number with ::after instead and let the page keep its text.
  function beginNumOverlay(el, m) {
    try {
      if (!(el instanceof HTMLElement) || el.childElementCount || el.getRootNode() !== document) return false;
      if (!['none', 'normal'].includes(getComputedStyle(el, '::after').content)) return false;
      const cs = getComputedStyle(el);
      const id = 'num' + (++numHoldSeq);
      const sel = '[data-still-num-id="' + id + '"]';
      holdRules.set(id, sel + ' { font-size: 0 !important; } ' +
        sel + '::after { content: attr(data-still-num) !important; font-size: ' + cs.fontSize +
        ' !important; line-height: ' + cs.lineHeight + ' !important; letter-spacing: ' +
        cs.letterSpacing + ' !important; }');
      el.setAttribute('data-still-num', m.held);
      el.setAttribute('data-still-num-id', id);
      renderHoldRules();
      m.overlay = id;
      return true;
    } catch (e) { return false; }
  }
  function endNumOverlay(el, m) {
    if (!m.overlay) return;
    holdRules.delete(m.overlay);
    renderHoldRules();
    el.removeAttribute('data-still-num');
    el.removeAttribute('data-still-num-id');
    m.overlay = null;
  }
  function setNumText(el, text) {
    const node = numberTextIn(el.childNodes);
    if (node && node.data !== text) node.data = text;
  }
  // Put the page's newest values on screen.
  function showNumbers(run) {
    for (const [el, m] of run.members) {
      if (m.overlay) el.setAttribute('data-still-num', m.want);
      else {
        // Only replace text we put there. If the page has since drawn something
        // else (cleared the element, then appended a new number), that is newer.
        const node = numberTextIn(el.childNodes);
        if (node && node.data === m.held) node.data = m.want;
      }
      m.held = m.want;
    }
    run.shownAt = performance.now();
  }
  function dropNumRun(group, run) {
    clearTimeout(run.timer);
    for (const [el, m] of run.members) endNumOverlay(el, m);
    numRuns.delete(group);
  }
  function landNumRun(group, run) {
    showNumbers(run);
    for (const [el, m] of run.members) endNumOverlay(el, m);
    if (numObserver) numObserver.takeRecords(); // our own writes only: records are delivered before timers run
    run.holding = false;
    // Keep counting for a while, so a slow ticker (every 250ms) adds up to a run.
    run.timer = setTimeout(() => { dropNumRun(group, run); }, NUM_RESET_MS);
  }

  function handleNumberChange(el, old, cur, now) {
    const group = numGroupOf(el, old);
    let run = numRuns.get(group);
    if (!run) {
      if (!isNumberChange(old, cur)) return;
      run = { members: new Map(), holding: false, startedAt: now, shownAt: 0, lastAt: -Infinity, gap: 0, changes: 0, timer: null };
      numRuns.set(group, run);
    }
    if (!run.holding) {
      run.holding = true;
      run.startedAt = now;
      run.shownAt = now + NUM_LONG_MS - NUM_REFRESH_MS;
      run.members.clear();
    }
    let m = run.members.get(el);
    if (!m) { m = { held: old, want: null, same: 0, values: 0, overlay: null }; run.members.set(el, m); }
    if (cur === m.want) m.same++;
    else {
      m.same = 0; m.values++; m.want = cur;
      if (now !== run.lastAt) {
        run.changes++;
        if (run.lastAt > -Infinity) run.gap = now - run.lastAt;
        run.lastAt = now;
      }
    }

    // One value, over and over, that is not what we show: see beginNumOverlay.
    // Not when it is 0 — that is a count-up from 0 still rounding down.
    if (!m.overlay && m.values === 1 && m.same >= NUM_STARVE_WRITES && cur !== m.held && /[1-9]/.test(cur)) {
      if (!beginNumOverlay(el, m)) {
        numExempt.add(el);
        landNumRun(group, run);
        return;
      }
    }

    if (now - run.shownAt >= NUM_REFRESH_MS) showNumbers(run);
    else if (!m.overlay) setNumText(el, m.held);

    clearTimeout(run.timer);
    const quiet = run.changes >= NUM_RUN_CHANGES
      ? Math.min(NUM_SETTLE_MAX_MS, Math.max(NUM_SETTLE_MS, run.gap * 2.5)) : NUM_SETTLE_MS;
    run.timer = setTimeout(() => { landNumRun(group, run); }, quiet);
  }

  function releaseAllNumbers() {
    for (const [group, run] of numRuns) {
      if (run.holding) showNumbers(run);
      dropNumRun(group, run);
    }
    if (numObserver) numObserver.takeRecords();
  }

  function observeNumbers() {
    const noteInput = (e) => {
      if (e.type === 'input' || /^[\d.,]$|^(?:Backspace|Delete|ArrowUp|ArrowDown)$/.test(e.key)) numInputAt = performance.now();
    };
    ['input', 'keydown'].forEach((t) => {
      document.addEventListener(t, noteInput, { capture: true, passive: true });
    });
    numObserver = new MutationObserver((mutations) => {
      if (!enabled || siteAllowed) return;
      const before = new Map(); // element -> its number text at the last paint
      for (const m of mutations) {
        let el, old;
        if (m.type === 'characterData') {
          el = m.target.parentElement;
          old = m.oldValue;
        } else {
          if (!m.removedNodes.length) continue;
          const node = numberTextIn(m.removedNodes);
          if (!node) continue;
          el = m.target;
          old = node.data;
        }
        if (!el || before.has(el) || !hasDigit(old) || old.length > NUM_MAX_LEN) continue;
        before.set(el, old);
      }
      if (!before.size) return;
      const now = performance.now();
      const users = now - numInputAt < NUM_INPUT_MS || isDragging(now);
      for (const [el, old] of before) {
        if (NUM_SKIP_TAGS.has(el.tagName) || el.isContentEditable || numExempt.has(el)) continue;
        const node = numberTextIn(el.childNodes);
        if (!node) continue;
        if (users) {
          const group = numGroupOf(el, old), run = numRuns.get(group), held = run && run.members.get(el);
          if (held) held.want = node.data;
          if (run && run.holding) landNumRun(group, run);
          continue;
        }
        handleNumberChange(el, old, node.data, now);
      }
      numObserver.takeRecords(); // our own writes
    });
    numObserver.observe(document.documentElement, {
      subtree: true, childList: true, characterData: true, characterDataOldValue: true,
    });
  }

  // --- MutationObserver ---

  let scanTimer = null;

  function scheduleScan() {
    if (scanTimer) return;
    if (typeof requestIdleCallback === 'function') {
      scanTimer = requestIdleCallback(() => { scanTimer = null; scanAll(); });
    } else {
      scanTimer = setTimeout(() => { scanTimer = null; scanAll(); }, 50);
    }
  }

  function observeMutations() {
    const observer = new MutationObserver((mutations) => {
      let needsScan = false;
      const restyled = new Set(); // added or re-classed: check for GIF backgrounds
      if (NETWORK_GIF_RULE && enabled && !siteAllowed) passOnStills(mutations); // before the new ones are looked at
      const reclassed = new Set();
      for (const mutation of mutations) {
        if (mutation.type === 'childList') {
          for (const node of mutation.addedNodes) {
            if (node.nodeType === Node.ELEMENT_NODE) {
              restyled.add(node);
              if (node.tagName === 'IMG') {
                processImage(node);
              } else if (node.tagName === 'VIDEO') {
                handleVideo(node);
              } else if (node.querySelectorAll) {
                node.querySelectorAll('img').forEach(processImage);
                node.querySelectorAll('video').forEach(handleVideo);
                // Check for SVG animations in added subtree
                if (node.tagName === 'SVG' || node.querySelector?.('svg, animate, animateTransform, animateMotion, set')) {
                  killSVGAnimations();
                }
                needsScan = true;
              }
            }
          }
        } else if (mutation.type === 'attributes') {
          const target = mutation.target;
          if (mutation.attributeName === 'class') {
            if (target.getAttribute('class') !== mutation.oldValue) {
              reclassed.add(target);
              restyled.add(target);
            }
            continue;
          }
          // data-still-off (on <html>) is our disable/allowlist signal to the
          // main-world canvas patch — but it lives in the page-visible DOM, so
          // a page script could set it to switch canvas freezing off (or clear
          // it to fight an allowlist). Re-assert the truth from extension
          // state on any foreign write: the isolated world has equal DOM
          // authority, so the page cannot win this exchange.
          if (target === document.documentElement &&
              (mutation.attributeName === 'data-still-off' ||
               mutation.attributeName === 'data-still-on')) {
            const wantOff = !enabled || siteAllowed;
            if (wantOff !== target.hasAttribute('data-still-off')) {
              try {
                if (wantOff) target.setAttribute('data-still-off', '');
                else target.removeAttribute('data-still-off');
              } catch (e) {}
            }
            // data-still-on is the main-world play() refusal's readiness
            // signal; a page clearing it would switch video protection off.
            if (wantOff === target.hasAttribute('data-still-on')) {
              try {
                if (wantOff) target.removeAttribute('data-still-on');
                else target.setAttribute('data-still-on', '');
              } catch (e) {}
            }
            continue;
          }
          // A page (re)setting a GIF poster on a light-DOM video.
          if (mutation.attributeName === 'poster') {
            if (target.tagName === 'VIDEO') stillPoster(target);
            continue;
          }
          // Skip already-replaced images — the lock and CSS handle them
          if (target.tagName === 'IMG' && target.dataset.still === 'replaced') {
            const descriptor = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'src');
            if (descriptor) {
              const currentSrc = descriptor.get.call(target);
              if (currentSrc !== PLACEHOLDER) {
                descriptor.set.call(target, PLACEHOLDER);
              }
            }
            continue;
          }
          if (target.tagName === 'IMG' && onStillImgChange(target, target, mutation.attributeName)) continue;
          // Re-process on src change unless the image is mid-probe (await'ing
          // load event). In particular, `static` images MUST be re-processed:
          // a lazy-load swap from a 1×1 spacer (marked static) to a real
          // animated GIF would otherwise leak through unblocked.
          if (target.tagName === 'IMG' && target.dataset.still !== 'probing') {
            target.dataset.still = '';
            processImage(target);
          }
          // Re-clear <source> if page JS restores it on a replaced <picture>
          if (target.tagName === 'SOURCE' && target.parentElement?.tagName === 'PICTURE') {
            const img = target.parentElement.querySelector('img');
            if (img && onStillImgChange(img, target, mutation.attributeName)) continue;
            const replacedImg = target.parentElement.querySelector('img[data-still="replaced"]');
            if (replacedImg) {
              target.removeAttribute('srcset');
              target.removeAttribute('src');
            }
          }
          // Late-bound video src — Google sometimes inserts <video> first then
          // assigns src as the carousel scrolls into view. Re-check on src
          // change so we still catch the AR-shopping pattern.
          if (target.tagName === 'VIDEO' && target.dataset.stillVideo !== 'blocked') {
            if (isVideoPreviewToBlock(target)) blockVideoPreview(target);
          }
          if (target.tagName === 'SOURCE' && target.parentElement?.tagName === 'VIDEO') {
            const v = target.parentElement;
            if (v.dataset.stillVideo !== 'blocked' && isVideoPreviewToBlock(v)) blockVideoPreview(v);
          }
          // A <canvas> the main-world patch has frozen (an animated WebGL/2D or
          // worker/offscreen canvas). Count it on the badge once — the main
          // world can't reach the extension APIs, so the tally happens here.
          if (target.tagName === 'CANVAS' && !target.__stillCounted) {
            const state = target.dataset.stillCanvas;
            if (state === 'frozen' || state === 'frozen-worker') {
              target.__stillCounted = true;
              sendMsg({ type: 'imageFrozen' });
            }
          }
        }
      }
      if (reclassed.size) handleClassChanges(reclassed);
      if (restyled.size) checkBackgroundsNow(restyled);
      if (needsScan) scheduleScan();
    });

    // NOTE: 'd' is intentionally NOT in the filter — the handler has no
    // branch for SVG geometry (main-world-patch.js owns that), and a D3
    // chart animating `d` per rAF tick would fire this callback every frame
    // for nothing.
    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeOldValue: true,
      attributeFilter: ['class', 'src', 'srcset', 'poster', 'data-still-canvas', 'data-still-off', 'data-still-on']
    });

  }

  // NOTE: the SVG geometry-attribute prototype patch that defuses D3-style
  // chart reveals (Fidelity pie chart pattern) lives in main-world-patch.js
  // and runs at document_start via a separate manifest.json content_scripts
  // entry with "world": "MAIN". This is mandatory: content scripts run in
  // an isolated world by default, and prototype patches there only affect
  // the isolated world's Element.prototype — not the page's. We still ship
  // the CSS rule `svg [data-still-svg-settling] { visibility: hidden !important }`
  // in the <style> block above (injected from this isolated-world script),
  // which works cross-world because CSS applies to rendered DOM regardless
  // of which world the rule was added from.

  // --- CSS animation cancellation ---

  function cancelAnimations() {
    // `Animation.cancel()` reverts to PRE-animation style. `finish()` jumps to
    // the end of the active duration — but for a finite animation with fill:none
    // (default), once the active period ends the animated properties no longer
    // apply and the element reverts anyway. To reliably "snap to the end state"
    // regardless of the author's fill mode (the migraine-safety goal: "show
    // whatever the animation is progressing toward"), we upgrade fill to
    // 'forwards' via updateTiming() before calling finish(). This works for
    // Fidelity-style SVG stroke-dashoffset reveals (pie chart fill animation)
    // where the author didn't set fill: forwards — the animated pie stays fully
    // drawn instead of reverting to an invisible base.
    //
    // Rules:
    //   - Infinite iterations: cancel() — no meaningful end state; these are the
    //     ones we actually want to stop outright (spinners, loops).
    //   - Finite with any fill mode: upgrade to fill:forwards + finish() —
    //     snaps instantly to the animation's end state and keeps it there.
    try {
      for (const a of document.getAnimations({ subtree: true })) {
        neutralizeAnimation(a);
      }
    } catch (e) {}
    for (const root of liveCoveredRoots()) cancelAnimationsIn(root);
  }


  // Chained-animation guard. A page that sequences finite animations through
  // their finished promises (or restarts a CSS animation on animationend)
  // spins forever once each one finishes instantly: finish → promise resolves
  // in a microtask → next animate() → finish → … with no frame in between,
  // and the main thread never yields (measured: page.evaluate hung). After a
  // burst of neutralizations on the same element, cancel() instead — the
  // finished promise rejects, no animationend fires, and the chain stops with
  // the element in its resting style. (StopTheMadness's "Protect animation
  // end" exists for the same reason.)
  // Two tiers, both counting only GENUINE new starts (neutralizeAnimation
  // returns early for an already-finished animation, so the repeated timed /
  // mutation-driven passes over the same snapped animation never count — they
  // used to, and a plain `opacity:0; animation: fadeIn 1s forwards` hero got
  // cancel()ed back to invisible after five passes inside a second):
  //  - same task: a finished-promise chain spins in microtasks, so more than
  //    BURST_TASK_N starts on one element before a macrotask runs is a spin;
  //  - per second: an animationend-restart loop yields a frame each lap, so it
  //    needs a time window — set well above legitimate rapid UI (a progress
  //    bar animating on every progress event runs ~10/s).
  const BURST_TASK_N = 8, BURST_N = 20, BURST_MS = 1000;
  const bursts = new WeakMap(); // target el -> { n, t0, taskN, epoch }
  let burstEpoch = 0, burstEpochArmed = false;
  function inBurst(a) {
    try {
      const el = a.effect && a.effect.target;
      if (!el) return false;
      if (!burstEpochArmed) {
        burstEpochArmed = true;
        setTimeout(() => { burstEpoch++; burstEpochArmed = false; }, 0);
      }
      const t = performance.now();
      let b = bursts.get(el);
      if (!b || t - b.t0 > BURST_MS) { b = { n: 0, t0: t, taskN: 0, epoch: burstEpoch }; bursts.set(el, b); }
      if (b.epoch !== burstEpoch) { b.epoch = burstEpoch; b.taskN = 0; }
      b.n++; b.taskN++;
      return b.taskN > BURST_TASK_N || b.n > BURST_N;
    } catch (e) { return false; }
  }
  function neutralizeAnimation(a) {
    try {
      // Already snapped to its end (by us, or naturally): nothing to do, and it
      // must not feed the burst counter — fill:forwards keeps a finished
      // animation in getAnimations(), so every later pass sees it again.
      if (a.playState === 'finished') return;
      const timing = a.effect && typeof a.effect.getComputedTiming === 'function'
        ? a.effect.getComputedTiming()
        : null;
      const iterations = timing && timing.iterations;
      if (iterations === Infinity || inBurst(a)) {
        a.cancel();
      } else if (a.effect && typeof a.effect.updateTiming === 'function') {
        // Force fill to forwards so the end state persists post-finish,
        // even if the author specified fill: none (default).
        try { a.effect.updateTiming({ fill: 'forwards' }); } catch (e) {}
        a.finish();
      } else {
        a.cancel();
      }
    } catch (e) {
      try { a.cancel(); } catch (e2) {}
    }
  }

  // Late-starting CSS animations. cancelAnimations() runs at load plus a few
  // timed passes (last at 10s) — an animation whose active period begins
  // AFTER that (hover-triggered keyframes, scroll-triggered reveals, lazy
  // widgets on long-lived pages) used to run untouched. `animationstart`
  // bubbles and fires for every CSS animation the moment it begins, so this
  // closes the hole for good. The handler runs in the same task, before the
  // next paint — at most one frame of the animation is ever visible.
  // (WAAPI element.animate() calls fire no such event; those remain covered
  // only by the timed passes — no reported site needs more yet.)
  // For an animation on ::before/::after the event's target is the element
  // that owns the pseudo-element, and plain getAnimations() leaves the
  // pseudo-element's animations out. That let every spinner drawn with ::after
  // and switched on by a class change spin untouched. { subtree: true }
  // includes them; asked for only then, because it walks the descendants too.
  function startedAnimations(e) {
    return e.target.getAnimations(e.pseudoElement ? { subtree: true } : undefined);
  }
  function installAnimationStartCanceller() {
    try {
      document.addEventListener('animationstart', (e) => {
        if (!enabled || siteAllowed) return;
        const t = e.target;
        if (!t || typeof t.getAnimations !== 'function') return;
        try {
          for (const a of startedAnimations(e)) neutralizeAnimation(a);
        } catch (err) {}
      }, { capture: true, passive: true });
    } catch (e) {}
  }

  // --- Init ---

  let initialized = false;

  function init() {
    if (initialized) return;
    initialized = true;

    document.addEventListener('load', onImageLoad, { capture: true, passive: true });
    scanAll();
    observeMutations();
    observeStyleMutations();
    watchStylesheetLoads();
    observeNumbers();
    installAnimationStartCanceller();

    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', () => { scanAll(); cancelAnimations(); });
    } else {
      cancelAnimations();
    }

    window.addEventListener('load', scanAll);

    // Backup cancellation passes for animations that appear after all the
    // usual hooks (lazy widgets, dashboards that load data async then render
    // an animated SVG, etc.). Cheap — cancelAnimations is just a
    // document.getAnimations() iteration; if there's nothing to cancel these
    // are near no-ops.
    [500, 1500, 4000, 10000].forEach((ms) => setTimeout(cancelAnimations, ms));
  }

  // Expose for testing
  if (typeof window !== 'undefined') {
    window.__still = {
      processImage, replaceWithPlaceholder, replacedURLs,
      isDefinitelyAnimated, isMaybeAnimated, hasStaticExtension, isExtensionless,
      isSpacer, isAnimatedDataGif,
      scanAll, scanBackgroundImages, killSVGAnimations, flaggedAnimatedURLs,
      cancelAnimations, neutralizeAnimation, handleStyleMutation, unpinAllStyles,
      isStylePinned: (el) => stylePins.has(el),
      isMotionWithheld: (el) => {
        const r = motionRuns.get(el);
        return !!(r && r.withholding);
      },
      isSelfAnimator: (el) => selfAnimators.has(el),
      isMotionExempt: (el) => motionExempt.has(el),
      isReadBackStepper: (el) => readBackSteppers.has(el),
      releaseAllMotion, releaseAllNumbers,
      isVideoPreviewToBlock, blockVideoPreview, pauseVideos, handleVideo,
      coverShadowRoot, shadowRootCovered, liveCoveredRoots,
      isAnimatedAVIFBuffer, isAnimatedWebPBuffer, isAnimatedPNGBuffer,
      checkOpenProbe, matchesHide, probeCache,
    };
  }

  checkState();
})();
