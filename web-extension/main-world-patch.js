/* Still — main-world patch
 *
 * Runs in the page's main JS world (not the content-script isolated world)
 * so that prototype patches here affect the SAME Element.prototype that
 * page scripts see when they call setAttribute.
 *
 * Loaded via manifest.json content_scripts entry with "world": "MAIN" at
 * document_start — fires BEFORE any page script has a chance to start
 * mutating SVG.
 *
 * Scope: defuse D3-style chart reveal animations that mutate an SVG
 * element's geometry attributes (`d` on path, cx/cy/r on circle, etc.)
 * every rAF tick. Neither CSS animation overrides, WAAPI cancellation,
 * nor stroke-dashoffset rules catch this because the geometry itself is
 * changing. The patch adds `data-still-svg-settling` synchronously on
 * every relevant write, and a 300ms debounced timer removes it once
 * mutations stop — meaning the chart has reached its final state. A CSS
 * rule in content.js (isolated world, via <style> injection) hides
 * elements with that attribute — except inside shadow roots, where
 * document-level CSS can't reach; those elements are hidden with inline
 * style instead (see the shadow DOM hide path below).
 */
(function () {
  // Marker so we can tell from outside whether this main-world script
  // ever ran on a page. Useful when diagnosing CSP / world:MAIN drops on
  // sites with strict CSPs (Google's `require-trusted-types-for 'script'`
  // is the canonical case) — without this marker the only way to tell is
  // observing prototype.play.toString() at runtime, which is racy.
  try {
    if (document && document.documentElement) {
      document.documentElement.setAttribute('data-still-mwp', 'loaded');
    }
  } catch (e) {}

  const SETTLE_MS = 300;
  const svgSettleTimers = new WeakMap();
  const origSetAttribute = Element.prototype.setAttribute;
  const origSetAttributeNS = Element.prototype.setAttributeNS;

  function stillOff() {
    try {
      const de = document.documentElement;
      return !!(de && de.hasAttribute('data-still-off'));
    } catch (e) { return false; }
  }
  // `data-still-on` is content.js's "state resolved, protection active" signal
  // (set once storage answers enabled && !allowlisted; defended against page
  // writes like data-still-off). Playback refusal below waits for it: the
  // canvas/SVG paths can undo an early false positive, a rejected play()
  // promise cannot, so an allowlisted site must never see one.
  function stillOn() {
    try {
      const de = document.documentElement;
      return !!(de && de.hasAttribute('data-still-on') && !de.hasAttribute('data-still-off'));
    } catch (e) { return false; }
  }

  // --- Smooth-scroll neutering ---
  // A programmatic smooth scroll is animation: the page glides to a new
  // position over ~300-600ms. Google's SERP image carousel slides its strip
  // sideways to reveal the next set of thumbnails (user report 2026-08-17),
  // "back to top" buttons sweep the whole document, and single-page-app anchor
  // links coast to their target. content.js's CSS forces
  // `scroll-behavior: auto`, which handles CSS-declared smooth scrolling — but
  // per CSSOM-View an explicit `behavior: 'smooth'` in the options object wins
  // over the computed style, so those calls have to be rewritten here.
  //
  // Only the behavior is changed; the destination is untouched, so the page
  // ends up exactly where it intended to be — it just arrives immediately.
  // The positional arguments (scrollTo(x, y), scrollIntoView(true)) carry no
  // behavior of their own and defer to the CSS, so they need no rewriting.
  function instantOptions(opts) {
    if (!opts || typeof opts !== 'object') return opts;
    if (opts.behavior !== 'smooth') return opts;
    // Copy rather than mutate: callers reuse option objects, and a site that
    // reads back its own config shouldn't see us having edited it.
    var copy = {};
    try {
      for (var k in opts) copy[k] = opts[k];
    } catch (e) { return opts; }
    copy.behavior = 'instant';
    return copy;
  }

  // Patch the object that actually OWNS the method. Element's scroll methods
  // live on Element.prototype, but Chrome puts window's own scrollTo/scrollBy/
  // scroll directly on the window instance — patching Window.prototype there
  // just creates a shadowed method nobody calls (and pollutes the prototype
  // with an operation the engine never defined).
  function patchScrollMethod(target, name) {
    if (!target || !Object.prototype.hasOwnProperty.call(target, name)) return;
    var orig = target[name];
    if (typeof orig !== 'function') return;
    try {
      Object.defineProperty(target, name, {
        configurable: true,
        writable: true,
        value: function (a) {
          // Only the options-dictionary overload carries a behavior; the
          // positional forms defer to the CSS and pass through untouched.
          if (stillOff() || !a || typeof a !== 'object') return orig.apply(this, arguments);
          return orig.call(this, instantOptions(a));
        }
      });
    } catch (e) {}
  }

  ['scrollTo', 'scrollBy', 'scroll'].forEach(function (m) {
    patchScrollMethod(Element.prototype, m);
    // Whichever of the two actually holds it — engines differ.
    patchScrollMethod(window, m);
    if (typeof Window !== 'undefined') patchScrollMethod(Window.prototype, m);
  });
  patchScrollMethod(Element.prototype, 'scrollIntoView');

  // --- Scripted scroll-position animation (scrollLeft/scrollTop write runs) ---
  // The scroll methods above only cover animations the page asks the BROWSER to
  // run. The other half of carousels animate the scroll offset themselves, from
  // a timer, writing scrollLeft every frame. Google's SERP image carousel is
  // exactly this (user report 2026-08-17): clicking "Next" produces ~20 writes
  // 16ms apart easing 0 -> 417, from its xjs bundle. No scrollTo call, no rAF,
  // no CSS transition — invisible to every other defense here.
  //
  // Strategy: detect a RUN of writes to the same element (rapid + same
  // direction), rewind the one or two writes that already landed, and then
  // withhold the rest from the real scroll offset while serving the page its
  // own virtual value on read. When the writes stop, the final value is applied
  // in a single step. The element therefore moves once, at the end, instead of
  // twenty times — a hop, not a glide. A run that never ends (an auto-scrolling
  // marquee ticker) simply stays frozen, which is the whole point of Still.
  var RUN_GAP_MS = 50;    // writes further apart than this start a new run
  var RUN_CONFIRM = 2;    // writes in a run before we call it an animation
  var SCROLL_SETTLE_MS = 120; // quiet period that ends a run
  var USER_SCROLL_MS = 150;
  var scrollRuns = new WeakMap();

  // A page that mirrors one scroller onto another (synced table headers,
  // dual-pane diffs) writes scrollLeft rapidly too — but only while the user is
  // physically scrolling. Deferring those would freeze the mirrored pane and
  // read as broken, so recent real scroll input suspends the whole mechanism.
  var lastUserScrollAt = -Infinity;
  ['wheel', 'touchmove', 'keydown'].forEach(function (t) {
    try {
      document.addEventListener(t, function () { lastUserScrollAt = performance.now(); },
        { capture: true, passive: true });
    } catch (e) {}
  });

  function patchScrollOffset(name) {
    var d = Object.getOwnPropertyDescriptor(Element.prototype, name);
    if (!d || !d.get || !d.set) return;
    try {
      Object.defineProperty(Element.prototype, name, {
        configurable: true,
        enumerable: d.enumerable,
        get: function () {
          var st = scrollRuns.get(this);
          // While withholding, the page must see the position it asked for or
          // its own easing math (and any "am I there yet" check) breaks.
          if (st && st.deferring && st.axis === name) return st.virtual;
          return d.get.call(this);
        },
        set: function (v) {
          var now = performance.now();
          if (stillOff() || now - lastUserScrollAt < USER_SCROLL_MS) {
            scrollRuns.delete(this);
            return d.set.call(this, v);
          }
          var st = scrollRuns.get(this);
          if (!st || st.axis !== name || now - st.lastAt > RUN_GAP_MS) {
            // First write of a (possible) new run — let it through, but
            // remember where we were so we can undo it if a run develops.
            st = { axis: name, count: 1, preRun: d.get.call(this),
                   virtual: v, deferring: false, timer: null };
            scrollRuns.set(this, st);
            st.lastAt = now;
            d.set.call(this, v);
            armSettle(this, st, d);
            return;
          }
          st.count++;
          st.lastAt = now;
          st.virtual = v;
          if (!st.deferring && st.count >= RUN_CONFIRM) {
            st.deferring = true;
            // Rewind the write(s) that already landed so the run contributes
            // no visible movement at all before its final jump.
            try { d.set.call(this, st.preRun); } catch (e) {}
          }
          if (!st.deferring) d.set.call(this, v);
          armSettle(this, st, d);
        }
      });
    } catch (e) {}
  }

  function armSettle(el, st, d) {
    if (st.timer) clearTimeout(st.timer);
    st.timer = setTimeout(function () {
      scrollRuns.delete(el);
      if (!st.deferring) return;
      // The animation is over; land on its destination in one step.
      try { d.set.call(el, st.virtual); } catch (e) {}
    }, SCROLL_SETTLE_MS);
  }

  patchScrollOffset('scrollLeft');
  patchScrollOffset('scrollTop');

  // --- Shadow DOM hide path ---
  // The `data-still-svg-settling` attribute set below is hidden by a CSS rule
  // in content.js's document-level <style> — which cannot pierce shadow roots.
  // Chart libraries inside web components (ADP's Stencil `sdf-chart` wrapping
  // Highcharts: the pay-statements pie sweep rewrites each slice's `d` ~150
  // times over ~850ms) animate in exactly the same way but never match that
  // rule. The prototype patches DO fire for shadow elements (same
  // Element.prototype), so for elements whose root is a ShadowRoot we hide via
  // inline style instead, restoring the prior inline value once settled.
  const shadowHidden = new Set();       // elements currently inline-hidden
  const shadowPrevVis = new WeakMap();  // el -> [value, priority] pre-hide

  function hideShadowEl(el) {
    if (shadowHidden.has(el)) return;
    try {
      shadowPrevVis.set(el, [
        el.style.getPropertyValue('visibility'),
        el.style.getPropertyPriority('visibility'),
      ]);
      el.style.setProperty('visibility', 'hidden', 'important');
      shadowHidden.add(el);
    } catch (e) {}
  }

  function unhideShadowEl(el) {
    if (!shadowHidden.has(el)) return;
    shadowHidden.delete(el);
    const prev = shadowPrevVis.get(el);
    shadowPrevVis.delete(el);
    try {
      if (prev && prev[0]) el.style.setProperty('visibility', prev[0], prev[1] || '');
      else el.style.removeProperty('visibility');
    } catch (e) {}
  }

  // SVG geometry attributes that chart libraries animate. We keep this list
  // narrow on purpose — including `x`, `y`, `width`, `height` would catch bar-
  // chart reveal animations but also trigger 300ms hides on static SVG icons
  // that frameworks (React hydration, etc.) re-apply those attrs to during
  // mount. That flash-of-hidden-content across potentially every icon on a
  // page isn't worth the coverage. Chart libraries targeting those attrs
  // specifically will slip through; revisit if reported.
  const GEOM_ATTRS = new Set([
    'd', 'points', 'transform',
    'cx', 'cy', 'r', 'rx', 'ry',
    'x1', 'y1', 'x2', 'y2',
  ]);

  // --- Holding an SVG element that is already on screen ---
  // Hiding suits a chart's first draw: it appears once, finished. It is wrong
  // for an element that has already been shown. A clock hand or live chart
  // that changes every 350ms-1s was hidden for SETTLE_MS on every change, so
  // Still itself made it blink on and off several times a second. Once an
  // element has settled, later geometry writes are WITHHELD instead: the last
  // still picture stays up, the page reads back the values it asked for, and
  // the newest values land in one step when the writes pause. Writes that
  // never pause leave the picture frozen.
  const svgSettled = new WeakSet();  // elements shown at least once
  const svgHeld = new Map();         // el -> { attrs: Map(name -> value), timer }
  const origGetAttribute = Element.prototype.getAttribute;
  const origGetAttributeNS = Element.prototype.getAttributeNS;
  const origRemoveAttribute = Element.prototype.removeAttribute;
  const origRemoveAttributeNS = Element.prototype.removeAttributeNS;

  function landHeld(el) {
    const h = svgHeld.get(el);
    if (!h) return;
    svgHeld.delete(el);
    clearTimeout(h.timer);
    h.attrs.forEach(function (v, name) {
      try { origSetAttribute.call(el, name, v); } catch (e) {}
    });
  }
  function holdGeometry(el, name, value) {
    if (!svgSettled.has(el) || svgSettleTimers.has(el) || !el.ownerSVGElement ||
        !el.isConnected || stillOff()) {
      landHeld(el); // never leave an older value waiting behind a direct write
      return false;
    }
    let h = svgHeld.get(el);
    if (!h) { h = { attrs: new Map(), timer: null }; svgHeld.set(el, h); }
    h.attrs.set(name, String(value));
    clearTimeout(h.timer);
    h.timer = setTimeout(function () { landHeld(el); }, SETTLE_MS);
    return true;
  }
  // The value the page last asked for, or undefined when nothing is withheld.
  function heldValue(el, name) {
    if (!svgHeld.size) return undefined;
    const h = svgHeld.get(el);
    return h ? h.attrs.get(String(name)) : undefined;
  }
  function dropHeld(el, name) {
    const h = svgHeld.size ? svgHeld.get(el) : null;
    if (h) h.attrs.delete(String(name));
  }
  Element.prototype.getAttribute = function (name) {
    const v = heldValue(this, name);
    return v !== undefined ? v : origGetAttribute.apply(this, arguments);
  };
  Element.prototype.getAttributeNS = function (ns, name) {
    const v = ns ? undefined : heldValue(this, name);
    return v !== undefined ? v : origGetAttributeNS.apply(this, arguments);
  };
  Element.prototype.removeAttribute = function (name) {
    dropHeld(this, name);
    return origRemoveAttribute.apply(this, arguments);
  };
  Element.prototype.removeAttributeNS = function (ns, name) {
    if (!ns) dropHeld(this, name);
    return origRemoveAttributeNS.apply(this, arguments);
  };

  function markSettling(el) {
    origSetAttribute.call(el, 'data-still-svg-settling', '');
    // ownerSVGElement mirrors the CSS rule's `svg [data-still-svg-settling]`
    // descendant scoping: geometry writes on the <svg> root itself never hide.
    if (!shadowHidden.has(el) && el.ownerSVGElement && !stillOff()) {
      try {
        const root = el.getRootNode();
        if (typeof ShadowRoot !== 'undefined' && root instanceof ShadowRoot) {
          hideShadowEl(el);
        }
      } catch (e) {}
    }
    const existing = svgSettleTimers.get(el);
    if (existing) clearTimeout(existing);
    const t = setTimeout(() => {
      el.removeAttribute('data-still-svg-settling');
      svgSettleTimers.delete(el);
      svgSettled.add(el);
      unhideShadowEl(el);
    }, SETTLE_MS);
    svgSettleTimers.set(el, t);
  }

  // No-op writes are skipped: React/Vue re-renders re-apply IDENTICAL attr
  // values on every commit, and D3 writes static `transform`s on every <g>.
  // Marking those hid entire charts/icons for 300ms per render pass —
  // scroll-triggered re-renders (sticky headers, virtualized lists) made
  // whole widgets blink in and out while scrolling. Only a write that
  // actually CHANGES geometry indicates animation.
  Element.prototype.setAttribute = function (name, value) {
    if (this instanceof SVGElement && GEOM_ATTRS.has(name) &&
        this.getAttribute(name) !== String(value)) {
      if (holdGeometry(this, name, value)) return undefined;
      markSettling(this);
    } else if (heldValue(this, name) !== undefined) {
      return undefined; // the withheld value again: writing it now would show it early
    }
    return origSetAttribute.apply(this, arguments);
  };

  Element.prototype.setAttributeNS = function (ns, name, value) {
    if (this instanceof SVGElement && GEOM_ATTRS.has(name) &&
        this.getAttributeNS(ns, name) !== String(value)) {
      if (!ns && holdGeometry(this, name, value)) return undefined;
      markSettling(this);
    } else if (!ns && heldValue(this, name) !== undefined) {
      return undefined; // see setAttribute
    }
    return origSetAttributeNS.apply(this, arguments);
  };

  // Undo inline shadow hides when content.js signals disabled/allowlisted.
  // (The CSS-rule path needs no counterpart: content.js gates its own <style>.)
  // Same deferred install as the canvas off-observer below: documentElement
  // may not exist yet in test-harness init timing.
  function installSvgOffObserver() {
    try {
      new MutationObserver(function () {
        if (!stillOff()) return;
        Array.from(shadowHidden).forEach(unhideShadowEl);
        Array.from(svgHeld.keys()).forEach(landHeld);
      }).observe(document.documentElement, {
        attributes: true, attributeFilter: ['data-still-off'],
      });
      return true;
    } catch (e) { return false; }
  }
  if (!installSvgOffObserver()) {
    try {
      document.addEventListener('DOMContentLoaded', installSvgOffObserver, { once: true });
    } catch (e) {}
  }

  // Test hook (main world).
  try {
    window.__stillSvg = {
      shadowHiddenCount: function () { return shadowHidden.size; },
      heldCount: function () { return svgHeld.size; },
    };
  } catch (e) {}

  // --- jQuery animation disable ---
  // jQuery's .animate / .fadeIn / .slideUp etc use requestAnimationFrame and
  // write inline style per frame — invisible to our CSS transition override
  // and the WAAPI cancellation pass (they're not Animation objects). Pages
  // like president.mit.edu's hero "curtain-bars" sweep 6 colored bars across
  // the viewport via `$(el).delay(N).animate({left:'98%'}, 500–700)` — a
  // migraine-grade flourish that the rest of our pipeline misses.
  //
  // jQuery ships a global kill-switch: `jQuery.fx.off = true` completes every
  // animation synchronously on the next tick, skipping straight to the end
  // state. We intercept `window.jQuery` and `window.$` via defineProperty so
  // the flag is flipped the instant the page assigns either one. Zepto uses
  // the same `fx.off` convention so this patch covers it too.
  function patchAnimatedLibrary(v) {
    // jQuery's `.fx` is `Tween.prototype.init`, which is a function (with
    // .step, .speeds, .tick, .off attached). Zepto's `.fx` is also a function
    // (constructor). Check for function OR object — excluding only null/prim.
    if (v && v.fx && (typeof v.fx === 'object' || typeof v.fx === 'function')) {
      try { v.fx.off = true; } catch (e) { /* frozen / sealed fx */ }
    }
    return v;
  }
  function defineJQueryGlobal(name) {
    let slot = window[name];
    if (slot) patchAnimatedLibrary(slot);
    try {
      Object.defineProperty(window, name, {
        configurable: true,
        get: function () { return slot; },
        set: function (val) { slot = patchAnimatedLibrary(val); },
      });
    } catch (e) { /* existing non-configurable property; best-effort only */ }
  }
  defineJQueryGlobal('jQuery');
  defineJQueryGlobal('$');

  // --- HTMLMediaElement.play() interception for image-substitute videos ---
  // Inline <video> previews used as animated-GIF substitutes (Google Shopping
  // AR spin previews on the SERP, etc.) bypass autoplay blockers because they
  // ship with `muted+playsinline` (spec-exempt) and no `autoplay` attribute —
  // the page calls `.play()` from an IntersectionObserver/hover handler.
  //
  // We catch them two ways here, both synchronous to the .play() call so
  // there's no window in which a video can slip through:
  //   1. data-still-video="blocked" attribute (set by content.js when it
  //      walks the DOM; also set by us below when we match by URL).
  //   2. URL pattern check on src / currentSrc / <source> children. This is
  //      the race-safe path: Google inserts a video card and calls .play()
  //      in the SAME tick, before content.js's MutationObserver fires. If we
  //      gated only on the tag, the first .play() call would slip through
  //      (user reported: "after I scrolled down and started hovering, later
  //      stuff started playing"). The URL check runs before content.js has
  //      to do anything.
  const VIDEO_PREVIEW_BLOCKLIST_RE = /\/\/[^/]*\.gstatic\.com\/search-ar-dev\//i;
  function srcMatchesBlocklist(v) {
    const csrc = v.currentSrc;
    if (csrc && VIDEO_PREVIEW_BLOCKLIST_RE.test(csrc)) return true;
    const src = v.getAttribute && v.getAttribute('src');
    if (src && VIDEO_PREVIEW_BLOCKLIST_RE.test(src)) return true;
    if (v.querySelectorAll) {
      const sources = v.querySelectorAll('source');
      for (let i = 0; i < sources.length; i++) {
        const ss = sources[i].getAttribute && sources[i].getAttribute('src');
        if (ss && VIDEO_PREVIEW_BLOCKLIST_RE.test(ss)) return true;
      }
    }
    return false;
  }
  // Gesture scoping for the user-play mark (user report 2026-08-17: dismissing
  // Threads' login modal let the feed video that scrolled in a moment later
  // keep playing). navigator.userActivation.isActive is page-global and stays
  // set for ~5s after ANY click, so on its own it can't tell "clicked play"
  // from "clicked something unrelated, then the page played a video". Track
  // where the last pointer gesture landed and when each video last started
  // loading; a click only authorizes a play it plausibly caused. Keydowns stay
  // target-agnostic (players bind space/k at the document level) — and Escape
  // never reaches here because Chrome doesn't count it as activation.
  // Pointer position kept in PAGE coordinates — scrolling between the click
  // and the play would otherwise drag a stale viewport point across unrelated
  // videos.
  var mwPointerAt = -Infinity, mwPointerX = 0, mwPointerY = 0, mwKeyAt = -Infinity;
  var mwPointerHref = '';
  var MW_CLICK_PAD_PX = 40;
  // Is this event on a carousel's previous/next arrow? Such a click asks for
  // the next picture, never for playback — but the arrow lies on top of the
  // media, so the "click landed on the video" rule authorized the video under
  // it, and the slide that moved into that spot (user report 2026-12-31,
  // instagram.com). Told by geometry, not wording, so it works in any
  // language: a small control at the left or right edge of a much larger box,
  // about halfway up. A player's own controls sit in the middle or along the
  // bottom; a control labelled as playback never counts.
  // Keep in step with the copy in content.js.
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
  // A touch that turns into a SCROLL is not a tap on whatever it started
  // over. On a phone every flick begins with a touchstart, and a feed video
  // fills the screen width, so the finger routinely lands on one — and the
  // 2s window then authorized the player's next IntersectionObserver play()
  // as if the user had tapped the video (nytimes.com, iOS Safari, report
  // 2026-09-21: the video played under the scroll, and with a pause-on-play
  // blocker alongside — StopTheMadness — the player's retry loop strobed the
  // poster and play button, ~200 toggles per 1.5s while scrolling back up
  // over it). Once the finger has moved past tap slop, or the browser takes
  // the gesture over for scrolling (pointercancel), the recorded POINT is
  // voided so it authorizes nothing; the TIME is kept, so the loadstart
  // hygiene rule is unchanged. A tap never moves, so taps still authorize.
  var MW_TAP_SLOP_PX = 12;
  var mwTouchX0 = 0, mwTouchY0 = 0;
  function mwVoidPointer() { mwPointerX = NaN; mwPointerY = NaN; }
  try {
    document.addEventListener('pointerdown', function (e) {
      if (e.isTrusted === false) return;
      if (isCarouselArrow(e)) { mwPointerAt = mwKeyAt = -Infinity; return; }
      mwPointerAt = performance.now();
      mwPointerX = e.clientX + window.scrollX; mwPointerY = e.clientY + window.scrollY;
      mwPointerHref = location.href;
    }, { capture: true, passive: true });
  } catch (e) {}
  try {
    document.addEventListener('touchstart', function (e) {
      if (e.isTrusted === false) return;
      if (isCarouselArrow(e)) { mwPointerAt = mwKeyAt = -Infinity; return; }
      mwPointerAt = performance.now();
      var t = e.touches && e.touches[0];
      if (t) {
        mwPointerX = t.clientX + window.scrollX; mwPointerY = t.clientY + window.scrollY;
        mwTouchX0 = t.clientX; mwTouchY0 = t.clientY;
      }
      mwPointerHref = location.href;
    }, { capture: true, passive: true });
    document.addEventListener('touchmove', function (e) {
      if (e.isTrusted === false) return;
      var t = e.touches && e.touches[0];
      if (t && (Math.abs(t.clientX - mwTouchX0) > MW_TAP_SLOP_PX ||
                Math.abs(t.clientY - mwTouchY0) > MW_TAP_SLOP_PX)) mwVoidPointer();
    }, { capture: true, passive: true });
    ['touchcancel', 'pointercancel'].forEach(function (type) {
      document.addEventListener(type, function (e) {
        if (e.isTrusted === false) return;
        mwVoidPointer();
      }, { capture: true, passive: true });
    });
  } catch (e) {}
  try {
    document.addEventListener('keydown', function (e) {
      if (e.isTrusted === false) return;
      // Same exclusions as content.js: these never mean "play".
      if (e.key === 'Escape' || e.key === 'ArrowLeft' || e.key === 'ArrowRight') return;
      if ((e.key === 'Enter' || e.key === ' ') && isCarouselArrow(e)) { mwPointerAt = mwKeyAt = -Infinity; return; }
      mwKeyAt = performance.now();
    }, { capture: true, passive: true });
  } catch (e) {}
  try {
    document.addEventListener('loadstart', function (e) {
      var t = e.target;
      if (t && t.tagName === 'VIDEO') {
        try { t.__stillMwLoadstartAt = performance.now(); } catch (err) {}
      }
    }, true);
  } catch (e) {}
  // Hosts where no video ever plays, not even on a tap (user request
  // 2026-11-25, x.com on iPhone: opening a post started its video and the
  // reply videos, and an accidental tap on a video is no more welcome). The
  // per-site toggle in the popup still lifts it, via stillOn(). Keep in step
  // with NO_PLAY_HOSTS in content.js.
  var MW_NO_PLAY_HOSTS = ['x.com', 'twitter.com'];
  var mwNoPlayHost = (function () {
    try {
      var h = location.hostname.replace(/\.$/, '');
      return MW_NO_PLAY_HOSTS.some(function (d) { return h === d || h.slice(-(d.length + 1)) === '.' + d; });
    } catch (e) { return false; }
  })();
  // Video refusal is on: stillOn() everywhere, and on no-play hosts also in
  // the window before content.js has read storage (fail closed: a cold load of
  // an x.com post must not play a frame). Only data-still-off — disabled or
  // allowlisted, known for sure — lifts it there.
  function mwPlayBlockOn() {
    return stillOn() || (mwNoPlayHost && !stillOff());
  }
  function mwGestureAuthorizes(v) {
    if (mwNoPlayHost) return false;
    // Every activation-granting input (pointerdown/touch tap/non-Escape
    // keydown) also hits our capture-phase listeners, so "isActive with no
    // gesture recorded" shouldn't happen — fail closed if it somehow does;
    // content.js's own gesture tracker is the second chance.
    if (mwPointerAt === -Infinity && mwKeyAt === -Infinity) return false;
    // The activation bit may come from an input we deliberately ignore (an
    // arrow key), so an old recorded gesture must not stand in for it.
    if (performance.now() - Math.max(mwPointerAt, mwKeyAt) > 5000) return false;
    // Same rule as content.js gestureAuthorizesPlay: a recent key authorizes
    // regardless of a later click elsewhere — a refused play() can't be undone,
    // so this world must never be the stricter of the two.
    if (mwKeyAt >= mwPointerAt || performance.now() - mwKeyAt < 2000) return true;
    var r = null;
    try { r = v.getBoundingClientRect(); } catch (e) {}
    if (r && r.width > 0 && r.height > 0) {
      var left = r.left + window.scrollX, top = r.top + window.scrollY;
      if (mwPointerX >= left - MW_CLICK_PAD_PX && mwPointerX <= left + r.width + MW_CLICK_PAD_PX &&
          mwPointerY >= top - MW_CLICK_PAD_PX && mwPointerY <= top + r.height + MW_CLICK_PAD_PX) {
        return true;
      }
    }
    // Click elsewhere, but it NAVIGATED (SPA thumbnail click → watch page) and
    // this video began loading after it: the click caused the playback. The
    // href gate keeps infinite feeds (Threads) from getting their lazily
    // inserted videos authorized by an unrelated click. readyState 0 is the
    // loadstart rule's synchronous twin — `src = ...; v.play()` in one task
    // calls play() before the queued loadstart event has fired.
    // A swipe that changed the URL is paging, so a voided point never counts.
    if (location.href === mwPointerHref || mwPointerX !== mwPointerX) return false;
    if (v.__stillMwLoadstartAt !== undefined && v.__stillMwLoadstartAt >= mwPointerAt) return true;
    return v.readyState === 0;
  }

  const origMediaPlay = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function () {
    const tagged = this.getAttribute && this.getAttribute('data-still-video') === 'blocked';
    if (tagged || srcMatchesBlocklist(this)) {
      try { this.pause(); } catch (e) {}
      // Tag the element so the CSS hide rule + MutationObserver re-checks
      // also see it. setAttribute writes a real DOM attribute that's visible
      // to the isolated-world content script too.
      try {
        if (!tagged && this.setAttribute) this.setAttribute('data-still-video', 'blocked');
      } catch (e) {}
      return Promise.resolve();
    }
    // Record user-initiated playback so the content script's re-pause pass
    // leaves this video alone (it re-pauses autoplaying videos on every scan;
    // without this mark it kept pausing YouTube mid-watch).
    // userActivation.isActive is the TRANSIENT bit — true only briefly after
    // a real gesture — so script-driven autoplay retries don't qualify. It is
    // page-global, though, so additionally require the gesture to be scoped to
    // this video (see mwGestureAuthorizes above).
    let gestured = false;
    try {
      gestured = !!(this.setAttribute && mwActivationActive() && mwGestureAuthorizes(this));
      if (gestured) this.setAttribute('data-still-user-play', '');
    } catch (e) {}
    // Ungestured <video> playback is REFUSED here, in the page world, rather
    // than paused after the fact by content.js's play listener. Two reasons.
    // Reach: a prototype patch sees every <video>, including ones inside
    // shadow roots, where content.js's document-level listeners and
    // querySelectorAll are blind (nytimes.com's betamax web components are
    // the canonical case — Still had zero effect on them). Shape: pausing
    // AFTER the play event fights players that re-call play() whenever
    // playback stops unexpectedly; measured on nytimes.com 2026-09-11, that
    // fight is ~1,200 play() calls per scroll pass with the play button's
    // `display` toggling ~120 times per 1.5s — a strobe, the opposite of
    // what Still is for. Rejecting with NotAllowedError is exactly what the
    // browser's own autoplay policy does, and players already handle it:
    // they settle into their poster/paused state and stop retrying.
    // Gated on stillOn() (state resolved + enabled + not allowlisted) — see
    // the note above stillOn(). content.js's play listener stays as the
    // backstop for pages whose CSP drops this world.
    try {
      if (this.tagName === 'VIDEO' && !gestured && mwPlayBlockOn() &&
          (mwNoPlayHost || !this.hasAttribute('data-still-user-play'))) {
        try { origMediaPause.call(this); } catch (e) {}
        return Promise.reject(mwNotAllowed());
      }
    } catch (e) {}
    return origMediaPlay.apply(this, arguments);
  };
  const origMediaPause = HTMLMediaElement.prototype.pause;
  function mwNotAllowed() {
    const msg = 'play() failed because the user didn\'t interact with the document first. (Still)';
    try { return new DOMException(msg, 'NotAllowedError'); } catch (e) {
      const err = new Error(msg); err.name = 'NotAllowedError'; return err;
    }
  }
  // "A gesture happened recently": the browser's transient activation bit,
  // OR a trusted pointer/key event seen by our own capture-phase listeners
  // inside content.js's 2s window. The second half matters because the
  // refusal must not be stricter than content.js's own gesture rule (a real
  // click followed by an SPA navigation, or a document-level keyboard
  // shortcut, authorizes a play in content.js and must here too), and it
  // covers engines without navigator.userActivation. Scope still comes from
  // mwGestureAuthorizes, so this never widens WHICH video a gesture unlocks.
  function mwActivationActive() {
    try {
      if (typeof navigator !== 'undefined' && navigator.userActivation &&
          navigator.userActivation.isActive) return true;
    } catch (e) {}
    return mwRecentInput();
  }
  function mwRecentInput() {
    const t = performance.now();
    return (t - mwPointerAt < 2000) || (t - mwKeyAt < 2000);
  }

  // --- Shadow-root media guard ---
  // Media events don't compose, so nothing dispatched on a <video> inside a
  // shadow root ever reaches content.js's document-level play/loadstart
  // listeners. The play() refusal above covers script-driven playback there;
  // this covers the rest — an `autoplay` attribute the browser honours
  // natively (no play() call), and the per-load user-play mark hygiene that
  // content.js does for light-DOM videos. Any retry the player makes after
  // our pause goes through play() and gets a clean refusal, so this cannot
  // start the pause-after-play fight described above. Roots created before
  // this patch ran (declarative shadow DOM) are not covered.
  function guardShadowRoot(root) {
    try {
      root.addEventListener('play', function (e) {
        const v = e.target;
        if (!v || v.tagName !== 'VIDEO' || !mwPlayBlockOn()) return;
        if (!mwNoPlayHost && v.hasAttribute('data-still-user-play')) return;
        if (mwActivationActive() && mwGestureAuthorizes(v)) {
          try { v.setAttribute('data-still-user-play', ''); } catch (err) {}
          return;
        }
        try { origMediaPause.call(v); } catch (err) {}
      }, true);
      root.addEventListener('loadstart', function (e) {
        const v = e.target;
        if (!v || v.tagName !== 'VIDEO') return;
        try { v.__stillMwLoadstartAt = performance.now(); } catch (err) {}
        if (mwRecentInput() && !mwNoPlayHost) return;
        try { v.removeAttribute('data-still-user-play'); } catch (err) {}
        if (!mwPlayBlockOn()) return;
        try { origMediaPause.call(v); } catch (err) {}
      }, true);
    } catch (e) {}
  }
  // --- Shadow-root motion coverage ---
  // content.js's transition kill is a document stylesheet and its animation
  // cancellation walks the document — neither crosses a shadow boundary, so
  // web-component UI was fully unprotected (gap-probe.mts, 2026-09-12). This
  // world sees every attachShadow() call, open or closed, so it adopts the
  // shared motion-kill sheet into each new root and listens for
  // animationstart there. The CSS text comes from the template <style> that
  // content.js publishes (single source of truth); a small fallback covers
  // the case where content.js hasn't run yet. content.js separately covers
  // declarative roots it finds during scans; the marker rule keeps the two
  // writers from double-covering a root.
  const SHADOW_CSS_FALLBACK = [
    '#-still-shadow-marker { --still: 1; }',
    '*, *::before, *::after { transition-duration: 0s !important; scroll-behavior: auto !important; }',
    // Specificity armor, same as content.js: a component sheet declaring
    // `transition: … !important` on an id/class selector beats the bare `*`.
    ':not(#-still-):not(#-still-):not(#-still-):not(#-still-):not(#-still-):not(#-still-),' +
    ':not(#-still-):not(#-still-):not(#-still-):not(#-still-):not(#-still-):not(#-still-)::before,' +
    ':not(#-still-):not(#-still-):not(#-still-):not(#-still-):not(#-still-):not(#-still-)::after' +
    ' { transition-duration: 0s !important; scroll-behavior: auto !important; }',
    'svg [data-still-svg-settling] { visibility: hidden !important; }',
    'video[data-still-video="blocked"] { display: none !important; }',
    'video[poster*=".gif" i] { visibility: hidden !important; }'
  ].join('\n');
  let mwShadowSheet = null;
  let mwSheetFromTemplate = false; // fallback text is replaced once the template exists
  const mwKnownRoots = [];   // WeakRefs to every root ever attached — never cleared, so a
                             // data-still-off blip can be followed by a re-cover
  const mwListenerRoots = new WeakSet();
  const mwCoveredRoots = []; // WeakRefs (no strong element Set — SPA-leak lesson)
  const mwCoveredSet = new WeakSet(); // roots we adopted the sheet into
  function mwShadowCss() {
    try {
      const t = document.getElementById('__still-shadow-css');
      if (t && t.textContent) return t.textContent;
    } catch (e) {}
    return SHADOW_CSS_FALLBACK;
  }
  function mwRootCovered(root) {
    try {
      for (const sh of root.adoptedStyleSheets || []) {
        try { if (sh.cssRules[0] && sh.cssRules[0].selectorText === '#-still-shadow-marker') return true; } catch (e) {}
      }
      return !!root.querySelector(':scope > style[data-still-shadow]');
    } catch (e) { return false; }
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
  // Two tiers, counting only genuine new starts (see content.js inBurst): a
  // same-task tier for finished-promise chains that spin in microtasks, and a
  // per-second tier for animationend-restart loops — set above legitimate
  // rapid UI (an upload bar calling animate() on every progress event, ~10/s,
  // froze at its 4th value under the old 4-per-second limit).
  const MW_BURST_TASK_N = 8, MW_BURST_N = 20, MW_BURST_MS = 1000;
  const mwBursts = new WeakMap(); // target el -> { n, t0, taskN, epoch }
  const mwSetTimeout = window.setTimeout.bind(window);
  let mwBurstEpoch = 0, mwBurstEpochArmed = false;
  function mwInBurst(a) {
    try {
      const el = a.effect && a.effect.target;
      if (!el) return false;
      if (!mwBurstEpochArmed) {
        mwBurstEpochArmed = true;
        mwSetTimeout(function () { mwBurstEpoch++; mwBurstEpochArmed = false; }, 0);
      }
      const t = performance.now();
      let b = mwBursts.get(el);
      if (!b || t - b.t0 > MW_BURST_MS) { b = { n: 0, t0: t, taskN: 0, epoch: mwBurstEpoch }; mwBursts.set(el, b); }
      if (b.epoch !== mwBurstEpoch) { b.epoch = mwBurstEpoch; b.taskN = 0; }
      b.n++; b.taskN++;
      return b.taskN > MW_BURST_TASK_N || b.n > MW_BURST_N;
    } catch (e) { return false; }
  }
  function mwNeutralizeAnimation(a) {
    // Mirror of content.js neutralizeAnimation: infinite → cancel (no end
    // state to show); finite → fill:forwards + finish (snap to the end).
    try {
      if (a.playState === 'finished') return; // already snapped; don't count it
      const timing = a.effect && typeof a.effect.getComputedTiming === 'function'
        ? a.effect.getComputedTiming() : null;
      if ((timing && timing.iterations === Infinity) || mwInBurst(a)) {
        a.cancel();
      } else if (a.effect && typeof a.effect.updateTiming === 'function') {
        // The fill upgrade is for CSS animations/transitions only. A
        // script-created animation keeps the fill its author chose: a filled
        // animation outranks every later inline-style and class write, so an
        // upgraded fade-out left a toast at opacity 0 forever after the page
        // re-showed it with `style.opacity = 1`. Without the upgrade finish()
        // lands exactly where the unblocked browser ends up — the base style,
        // plus whatever the page's own onfinish handler sets.
        const cssDriven = (typeof CSSAnimation === 'function' && a instanceof CSSAnimation) ||
          (typeof CSSTransition === 'function' && a instanceof CSSTransition);
        if (cssDriven) { try { a.effect.updateTiming({ fill: 'forwards' }); } catch (e) {} }
        a.finish();
      } else {
        a.cancel();
      }
    } catch (e) {
      try { a.cancel(); } catch (e2) {}
    }
  }
  function mwRefreshSheetText() {
    // The sheet may have been built from the fallback (first attachShadow ran
    // before content.js published its template). One shared sheet serves every
    // root, so swapping its text once upgrades them all.
    if (!mwShadowSheet || mwSheetFromTemplate) return;
    try {
      const t = document.getElementById('__still-shadow-css');
      if (t && t.textContent) { mwShadowSheet.replaceSync(t.textContent); mwSheetFromTemplate = true; }
    } catch (e) {}
  }
  function mwCoverShadowRoot(root) {
    if (!mwListenerRoots.has(root)) {
      mwListenerRoots.add(root);
      if (typeof WeakRef === 'function') mwKnownRoots.push(new WeakRef(root));
      try {
        root.addEventListener('animationstart', function (e) {
          // finish()/cancel() can't be undone, so wait for content.js's
          // "state resolved, protection active" signal like the animate() wrap
          // does — an allowlisted site must never lose an animation to the
          // startup race. Anything that started before the signal is swept
          // once when it appears (mwSweepKnownRoots).
          if (!stillOn()) return;
          const t = e.target;
          if (!t || typeof t.getAnimations !== 'function') return;
          // See startedAnimations in content.js: ::before/::after need subtree.
          try {
            t.getAnimations(e.pseudoElement ? { subtree: true } : undefined)
              .forEach(mwNeutralizeAnimation);
          } catch (err) {}
        }, true);
      } catch (e) {}
    }
    if (stillOff()) return;
    mwRefreshSheetText();
    if (mwRootCovered(root)) return;
    try {
      if ('adoptedStyleSheets' in root && typeof CSSStyleSheet === 'function') {
        if (!mwShadowSheet) {
          const css = mwShadowCss();
          mwShadowSheet = new CSSStyleSheet(); mwShadowSheet.replaceSync(css);
          mwSheetFromTemplate = css !== SHADOW_CSS_FALLBACK;
        }
        root.adoptedStyleSheets = [...root.adoptedStyleSheets, mwShadowSheet];
        mwCoveredSet.add(root);
      } else {
        const st = document.createElement('style');
        st.setAttribute('data-still-shadow', '');
        st.textContent = mwShadowCss();
        root.appendChild(st);
      }
      if (typeof WeakRef === 'function') mwCoveredRoots.push(new WeakRef(root));
    } catch (e) {}
  }
  // Component libraries assign the whole adopted-sheet list after creating
  // the root (Lit's adoptStyles: `renderRoot.adoptedStyleSheets = [...]`),
  // which silently drops the sheet adopted above — measured on kalakendar.com
  // (Shopify's Lit-based login components): three of six roots had lost it.
  // Re-append after any assignment that leaves it out. Our own assignments
  // include the sheet, so this never recurses; the uncover path removes the
  // root from the set first.
  try {
    const d = Object.getOwnPropertyDescriptor(ShadowRoot.prototype, 'adoptedStyleSheets');
    if (d && typeof d.set === 'function' && typeof d.get === 'function') {
      Object.defineProperty(ShadowRoot.prototype, 'adoptedStyleSheets', {
        configurable: true, enumerable: d.enumerable,
        get: d.get,
        set: function (v) {
          d.set.call(this, v);
          try {
            if (mwShadowSheet && mwCoveredSet.has(this) && !stillOff()) {
              const cur = d.get.call(this);
              if (Array.prototype.indexOf.call(cur, mwShadowSheet) === -1) d.set.call(this, [...cur, mwShadowSheet]);
            }
          } catch (e) {}
        },
      });
    }
  } catch (e) {}
  function mwUncoverShadowRoots() {
    for (const ref of mwCoveredRoots) {
      const root = ref.deref();
      if (!root) continue;
      mwCoveredSet.delete(root);
      try {
        if (mwShadowSheet && root.adoptedStyleSheets) {
          root.adoptedStyleSheets = root.adoptedStyleSheets.filter((sh) => sh !== mwShadowSheet);
        }
        root.querySelectorAll(':scope > style[data-still-shadow]').forEach((st) => st.remove());
      } catch (e) {}
    }
    mwCoveredRoots.length = 0;
  }
  // Re-cover after data-still-off goes away again (content.js reverts a page's
  // forged write within a task; a user can also toggle off→on), and sweep
  // animations that began before protection was confirmed — closed roots are
  // reachable from nowhere else.
  function mwSweepKnownRoots() {
    if (!stillOn()) return;
    mwRefreshSheetText();
    for (const ref of mwKnownRoots) {
      const root = ref.deref();
      if (!root) continue;
      mwCoverShadowRoot(root);
      try { if (typeof root.getAnimations === 'function') root.getAnimations().forEach(mwNeutralizeAnimation); } catch (e) {}
    }
  }
  function installShadowOffObserver() {
    try {
      new MutationObserver(function () { if (stillOff()) mwUncoverShadowRoots(); else mwSweepKnownRoots(); })
        .observe(document.documentElement, { attributes: true, attributeFilter: ['data-still-off', 'data-still-on'] });
      return true;
    } catch (e) { return false; }
  }
  if (!installShadowOffObserver()) {
    try { document.addEventListener('DOMContentLoaded', installShadowOffObserver, { once: true }); } catch (e) {}
  }

  const origAttachShadow = Element.prototype.attachShadow;
  if (typeof origAttachShadow === 'function') {
    Element.prototype.attachShadow = function () {
      const root = origAttachShadow.apply(this, arguments);
      guardShadowRoot(root);
      mwCoverShadowRoot(root);
      return root;
    };
  }

  // --- Web Animations API at the source ---
  // element.animate() fires no animationstart event, so content.js only
  // caught script-created animations during its timed passes (last at 10s).
  // A modal that animates itself closed a minute into the page ran untouched
  // (gap-probe.mts, 2026-09-12). Neutralize at creation instead, and again
  // after play()/reverse(): a finished animation restarts from the beginning
  // when played, and reverse() is how many close animations are built.
  // Gated on stillOn() (state resolved, not allowlisted) because a finish()
  // can't be undone the way an early canvas freeze can.
  const origElementAnimate = Element.prototype.animate;
  if (typeof origElementAnimate === 'function') {
    // Deferred by one microtask, not done inline: Chrome only queues the
    // `finish` event if a listener exists at the moment finish() runs, and
    // `el.animate(...).onfinish = () => el.remove()` attaches its handler
    // AFTER animate() returns — finishing inline silently dropped every such
    // callback (toasts and modals that never get removed). A microtask runs
    // after the caller's synchronous code and still before any frame paints.
    const mwQueueMicrotask = typeof queueMicrotask === 'function'
      ? queueMicrotask.bind(window)
      : function (f) { Promise.resolve().then(f); };
    Element.prototype.animate = function () {
      const anim = origElementAnimate.apply(this, arguments);
      try {
        if (anim && stillOn()) {
          mwQueueMicrotask(function () {
            try { if (stillOn()) mwNeutralizeAnimation(anim); } catch (e) {}
          });
        }
      } catch (e) {}
      return anim;
    };
  }
  if (typeof Animation === 'function' && Animation.prototype) {
    ['play', 'reverse'].forEach(function (m) {
      const orig = Animation.prototype[m];
      if (typeof orig !== 'function') return;
      Animation.prototype[m] = function () {
        const r = orig.apply(this, arguments);
        try { if (stillOn()) mwNeutralizeAnimation(this); } catch (e) {}
        return r;
      };
    });
  }

  // --- Animated <canvas> freezing ---
  // Canvas animations (WebGL shaders, 2D particle fields, worker/OffscreenCanvas
  // renders) are invisible to every other Still defense: they're not <img>,
  // <video>, SVG, CSS animation, or attribute mutation. We detect a canvas that
  // keeps repainting — a SUSTAINED run of paints, not the mere existence of
  // draws — and freeze it; one-shot/static canvases (charts, a single WebGL
  // scene, occasional redraws on resize/theme-toggle) are never touched.
  // Motion is the signal, not the element.
  //
  // Split across worlds like the rest of Still. This main-world code owns the
  // prototype hooks — getContext, the context's draw methods,
  // transferControlToOffscreen, and Worker.postMessage all execute in the page
  // world — and applies the freeze directly. The isolated content.js counts
  // freezes on the badge via the `data-still-canvas` attribute, and owns the
  // `data-still-off` disable/allowlist signal on <html>. That attribute is
  // page-visible, so content.js also DEFENDS it: foreign writes are reverted
  // from the isolated world, which the page cannot reach.
  (function () {
    var MIN_SIZE = 96;         // ignore small canvases (icon glyphs, sparklines)
    var FRAME_THRESHOLD = 3;   // paint-bursts in ONE run => animating (main thread)
    var TICK_THRESHOLD = 6;    // spaced postMessages in one run => animating
                               // (worker path; stricter so a short init
                               // handshake of 2-3 messages never trips it)
    var FRAME_GAP_MS = 5;      // draws closer together than this are one frame
    var RUN_RESET_MS = 300;    // silence longer than this starts a NEW run —
                               // unrelated one-shot redraws (load, resize,
                               // dark-mode toggle) minutes apart never
                               // accumulate into a false "animating"
    var TIME_MS = 400;         // ...or many draws still arriving this long into a run
    var TIME_DRAWS = 8;
    var ATTEMPT_MS = 250;      // min spacing of freeze-eligibility checks
                               // (sizeOK reads clientWidth = forced layout;
                               // never do that at draw-call rate)

    var origRAF = typeof window.requestAnimationFrame === 'function'
      ? window.requestAnimationFrame.bind(window) : null;

    function now() { try { return performance.now(); } catch (e) { return Date.now(); } }
    function stillOff() {
      try { var de = document.documentElement; return !!(de && de.hasAttribute('data-still-off')); }
      catch (e) { return false; }
    }
    // Layout size only, and the canvas must be in the document. A detached or
    // display:none canvas paints no pixels (no motion harm) and is commonly a
    // processing surface (video-frame analysis, thumbnailing) whose draws must
    // keep working — the first version's width-attribute fallback froze those.
    // If a hidden canvas is attached/shown later while still animating, the
    // classifier (which keeps evaluating) freezes it then.
    function sizeOK(canvas) {
      if (!canvas.isConnected) return false;
      return canvas.clientWidth >= MIN_SIZE && canvas.clientHeight >= MIN_SIZE;
    }

    var trackers = new WeakMap();   // canvas -> tracker
    var wrappedCtx = new WeakSet(); // contexts whose draw methods we've wrapped
    var trackedCount = 0;           // lets input listeners early-out on canvas-free pages

    function getTracker(canvas) {
      var tr = trackers.get(canvas);
      if (!tr) {
        tr = { frames: 0, count: 0, first: 0, lastDraw: 0, attemptAt: 0,
               frozen: false, noop: false };
        trackers.set(canvas, tr);
        trackedCount++;
      }
      return tr;
    }

    // Interaction exemption: a canvas the user CLICKS or TYPES into is an app
    // (game, map, drawing tool) — never freeze it, and undo an earlier freeze.
    // 'click'/'keydown' only — deliberately NOT wheel/touchstart/pointerdown:
    // scroll gestures target whatever sits under the pointer, so for a
    // full-viewport background canvas (the exact case this feature exists for)
    // wheel/touch-scroll would permanently unfreeze the animation the user
    // installed Still to stop. A touch that becomes a scroll never fires
    // 'click', and 'keydown' only reaches a canvas that holds focus — both
    // express intent to use the canvas, not to pass by it.
    function markInteracted(target) {
      if (!trackedCount) return;
      var el = target && target.nodeType === 1 ? target : null;
      var canvas = el && el.closest ? el.closest('canvas') : null;
      if (!canvas) return;
      canvas.__stillUserCanvas = true;
      var tr = trackers.get(canvas);
      if (tr && tr.frozen) unfreeze(canvas, tr);
    }
    ['click', 'keydown'].forEach(function (t) {
      try {
        document.addEventListener(t, function (e) { markInteracted(e.target); },
          { capture: true, passive: true });
      } catch (e) {}
    });

    // Shared classifier for draw calls (main thread) and worker frame-ticks.
    // Frames are derived from time gaps — no rAF wrapping needed: paints
    // closer than FRAME_GAP_MS are one visual frame, and RUN_RESET_MS of
    // silence resets the run, so only a sustained sequence of frames counts.
    function classify(canvas, tr, threshold) {
      if (tr.frozen || canvas.__stillUserCanvas) return false;
      var t = now();
      if (tr.lastDraw && t - tr.lastDraw > RUN_RESET_MS) {
        tr.frames = 0; tr.count = 0; tr.first = 0;
      }
      if (!tr.first) tr.first = t;
      if (!tr.lastDraw || t - tr.lastDraw > FRAME_GAP_MS) tr.frames++;
      tr.lastDraw = t;
      tr.count++;
      return tr.frames >= threshold ||
             (tr.count >= TIME_DRAWS && t - tr.first > TIME_MS);
    }

    function tryFreeze(canvas, tr, worker) {
      // Eligibility is re-checked (throttled) every time the classifier says
      // "animating": a canvas that is too small / hidden / disabled NOW gets
      // frozen later if it becomes eligible while still animating. The first
      // version's one-shot decisions left late-shown canvases animating
      // forever and re-enabled sites unprotected.
      var t = now();
      if (t - tr.attemptAt < ATTEMPT_MS) return;
      tr.attemptAt = t;
      if (stillOff() || !sizeOK(canvas)) return;
      tr.frozen = true;
      if (worker) {
        // Can't snapshot or no-op a transferred canvas (the page world can't
        // reach the worker's context) — hide it. Hiding alone guarantees no
        // motion reaches the screen, whatever the worker keeps rendering.
        try { canvas.style.setProperty('visibility', 'hidden', 'important'); } catch (e) {}
        try { canvas.setAttribute('data-still-canvas', 'frozen-worker'); } catch (e) {}
      } else {
        // Zero-DOM freeze: swallow draws from the NEXT frame boundary on. The
        // 2D bitmap / GL drawing buffer (preserved via getContext below) then
        // holds the last COMPLETE frame. Engaging mid-frame froze clear-then-
        // draw loops as a blank canvas — the clear ran, the scene draws were
        // swallowed. One extra frame of animation is the price of never
        // freezing a torn or blank image.
        var engage = function () { if (tr.frozen) tr.noop = true; };
        if (origRAF) origRAF(engage); else setTimeout(engage, 0);
        try { canvas.setAttribute('data-still-canvas', 'frozen'); } catch (e) {}
      }
    }

    // One unfreeze for both freeze kinds — the visibility removal is a no-op
    // for main-thread freezes and the counter reset is harmless for worker
    // ones. (The first version had two hand-copied paths; they drifted.)
    function unfreeze(canvas, tr) {
      tr.frozen = false; tr.noop = false;
      tr.frames = 0; tr.count = 0; tr.first = 0; tr.lastDraw = 0;
      try { canvas.style.removeProperty('visibility'); } catch (e) {}
      try { canvas.removeAttribute('data-still-canvas'); } catch (e) {}
    }

    // Draw entry points. Wrapping these feeds the classifier and, once frozen,
    // swallows the calls (freeze the frame + stop wasted paint work).
    var GL_DRAWS = ['drawArrays', 'drawElements', 'drawArraysInstanced',
                    'drawElementsInstanced', 'drawRangeElements', 'clear', 'clearBufferfv'];
    var CTX2D_DRAWS = ['drawImage', 'fill', 'stroke', 'fillRect', 'clearRect',
                       'putImageData', 'fillText', 'strokeText'];

    function wrapDraws(ctx, canvas, names) {
      if (wrappedCtx.has(ctx)) return;
      wrappedCtx.add(ctx);
      var tr = getTracker(canvas);   // closed over: no per-draw WeakMap lookups
      names.forEach(function (m) {
        var orig = ctx[m];
        if (typeof orig !== 'function') return;
        try {
          ctx[m] = function () {
            if (tr.noop) return undefined;   // frozen: swallow the draw
            if (classify(canvas, tr, FRAME_THRESHOLD)) tryFreeze(canvas, tr, false);
            // `this`, not the closed-over ctx: a borrowed method call
            // (ctx.drawImage.call(other, ...)) keeps native receiver
            // semantics instead of silently painting the wrong canvas.
            return orig.apply(this, arguments);
          };
        } catch (e) {}
      });
    }

    var origGetContext = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (type, attrs) {
      var t = String(type);
      var isGL = /webgl/i.test(t);
      var ctx;
      // Force preserveDrawingBuffer for WebGL so a frozen (no-op'd) canvas
      // keeps its last frame instead of losing the buffer after compositing.
      // Applied whether or not the page passed attrs (the first version keyed
      // on arguments.length and silently skipped the common no-attrs call,
      // defeating its own mechanism), but NOT when Still is off for the site.
      // Known cost: apps that legally rely on the implicit post-composite
      // clear may accumulate frames — but those repaint continuously and
      // would be frozen here anyway.
      if (isGL && !stillOff()) {
        var callAttrs = {};
        try {
          if (attrs && typeof attrs === 'object') { for (var k in attrs) callAttrs[k] = attrs[k]; }
        } catch (e) {}
        callAttrs.preserveDrawingBuffer = true;
        ctx = origGetContext.call(this, type, callAttrs);
      } else {
        ctx = arguments.length > 1
          ? origGetContext.call(this, type, attrs)
          : origGetContext.call(this, type);
      }
      try {
        if (ctx && (isGL || t === '2d')) {
          wrapDraws(ctx, this, isGL ? GL_DRAWS : CTX2D_DRAWS);
        }
      } catch (e) {}
      return ctx;
    };

    // --- Worker / OffscreenCanvas case ---
    // Rendering moves into a Worker: canvas.transferControlToOffscreen() ->
    // worker.postMessage(offscreen, [offscreen]). The page world can't reach
    // the worker's context, so there are no draw calls to count. The evidence
    // channel is the frame FEED instead: main-driven render loops post a
    // message to the worker every tick. Those go through the same classifier
    // (stricter threshold — an init handshake is 2-3 messages, a render loop
    // is a sustained stream), and a sustained tick run freezes the canvas by
    // hiding it. Messages are always DELIVERED, never suppressed: the first
    // version dropped ALL traffic to the render worker, which silently broke
    // pages that multiplex rendering with data/RPC on one worker — and the
    // dropped messages were unrecoverable after unfreezing. Hiding the canvas
    // already guarantees zero motion; killing the program was overreach.
    // Known gap, accepted: a fully worker-self-driven loop (worker-side rAF,
    // zero main-thread ticks) produces no observable evidence — hiding on no
    // evidence hid real static content (offscreen-rendered charts), which is
    // worse than missing the rare self-driving case.
    var offscreenSource = new WeakMap();   // OffscreenCanvas -> source <canvas>
    var workerCanvas = new WeakMap();      // Worker -> the source <canvas> it renders

    var origTransfer = HTMLCanvasElement.prototype.transferControlToOffscreen;
    if (typeof origTransfer === 'function') {
      HTMLCanvasElement.prototype.transferControlToOffscreen = function () {
        var off = origTransfer.apply(this, arguments);
        try { offscreenSource.set(off, this); getTracker(this); } catch (e) {}
        return off;
      };
    }

    if (typeof Worker !== 'undefined' && Worker.prototype && Worker.prototype.postMessage) {
      var origPost = Worker.prototype.postMessage;
      Worker.prototype.postMessage = function (msg, transferOrOpts) {
        try {
          var transfer = Array.isArray(transferOrOpts)
            ? transferOrOpts
            : (transferOrOpts && transferOrOpts.transfer);
          if (transfer) {
            for (var i = 0; i < transfer.length; i++) {
              var src = offscreenSource.get(transfer[i]);
              if (src) workerCanvas.set(this, src);
            }
          }
          var canvas = workerCanvas.get(this);
          if (canvas) {
            var tr = getTracker(canvas);
            if (classify(canvas, tr, TICK_THRESHOLD)) tryFreeze(canvas, tr, true);
          }
        } catch (e) {}
        return origPost.apply(this, arguments);
      };
    }

    // Undo every freeze when content.js signals disabled/allowlisted (it sets
    // data-still-off on <html> once storage resolves — which may land just
    // after an early freeze, so this is the self-correcting path). Frozen
    // canvases are found by attribute, not held in a Set: the first version's
    // strong Set retained SPA-discarded canvases (and their GL buffers) for
    // the page lifetime.
    function unfreezeAll() {
      try {
        document.querySelectorAll('canvas[data-still-canvas]').forEach(function (canvas) {
          var tr = trackers.get(canvas);
          if (tr) { unfreeze(canvas, tr); return; }
          try { canvas.style.removeProperty('visibility'); } catch (e) {}
          try { canvas.removeAttribute('data-still-canvas'); } catch (e) {}
        });
      } catch (e) {}
    }
    // documentElement normally exists at document_start, but not in every
    // embedding (test harness init scripts run pre-parse; defensive for odd
    // browser timings too) — retry the install once the DOM root exists.
    function installOffObserver() {
      try {
        new MutationObserver(function () { if (stillOff()) unfreezeAll(); })
          .observe(document.documentElement, { attributes: true, attributeFilter: ['data-still-off'] });
        return true;
      } catch (e) { return false; }
    }
    if (!installOffObserver()) {
      try {
        document.addEventListener('DOMContentLoaded', installOffObserver, { once: true });
      } catch (e) {}
    }

    // Test hook (main world).
    try {
      window.__stillCanvas = {
        frozenCount: function () {
          try { return document.querySelectorAll('canvas[data-still-canvas]').length; }
          catch (e) { return 0; }
        },
        isFrozen: function (c) { var tr = trackers.get(c); return !!(tr && tr.frozen); },
        MIN_SIZE: MIN_SIZE, FRAME_THRESHOLD: FRAME_THRESHOLD,
      };
    } catch (e) {}
  })();
})();
