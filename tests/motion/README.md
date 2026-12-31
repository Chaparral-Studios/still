# Motion testing harness

Headlessly records a website, frame-diffs the video, and reports whether
the Still extension is blocking motion. Nothing ever paints to your display
— safe for migraine-sensitive testing.

## Find motion Still misses (text only)

`find-missed.mts` loads each page with Still on, watches it load, then holds
still at the top, middle and bottom. It reports every area that keeps changing
and what is changing it. Anything found while holding still is looked at a second
time, so an ad that arrives late and then stops is not reported. Frames are compared in memory and never saved, so it
produces no recordings or images.

```bash
npx tsx tests/motion/find-missed.mts --self-test          # prove the detector works
npx tsx tests/motion/find-missed.mts https://example.com  # one or more pages
npx tsx tests/motion/find-missed.mts --sites tests/motion/watch-sites.txt --out /tmp/report.json
```

The same check runs on GitHub from Actions > Find missed motion > Run workflow.
It has no schedule. The report appears on the run's page.

Add `--view phone` for a phone-sized page. A page marked "partial" had hosts
that did not load, so "no motion found" there does not clear it.

It does not cover motion that only happens during scrolling (parallax, flicker
on scroll; use `diagnose-scroll.mts` or `diagnose-flicker.mts`), on hover, or
behind a sign-in. It ignores the blinking text cursor in a focused field.

## Files

- `record.mts` — Playwright headless recorder (optional extension load, optional cookies).
- `analyze.mts` — ffmpeg frame-diff, emits `motion.csv`, `heatmap.png`, `summary.json`.
- `run.sh` — orchestrator; default mode compares current tree vs `main`.
- `decrypt-chrome-cookies.mts` — pulls cookies for a domain from your local
  Chrome profile, decrypts with macOS Keychain, writes a Playwright JSON.

TypeScript scripts are run via `tsx` — no build step, no emit. Scoped
`tsconfig.json` in this directory.

Reports land in `reports/<slug>_<timestamp>/`.

## Prerequisites

- `ffmpeg` and `jq` on PATH (`brew install ffmpeg jq`).
- `npm install` at repo root (installs Playwright + stealth plugin + tsx).

## Quick start

```bash
# Baseline: no extension vs current tree
MODE=baseline ./tests/motion/run.sh https://example.com 20

# Compare current tree against main (default)
./tests/motion/run.sh https://example.com 20

# Just record current tree
MODE=single ./tests/motion/run.sh https://example.com 20

# Compare against a different git ref
REF=some-branch ./tests/motion/run.sh https://example.com 20
```

## Testing sites behind bot walls or auth

Some sites (Amazon, e.g.) block headless browsers. If you've already visited
the site in Chrome, you can pull your session cookies:

```bash
# 1. Find which Chrome profile you use (most recent Cookies mtime).
ls -lt ~/Library/Application\ Support/Google/Chrome/*/Cookies

# 2. Pull + decrypt cookies for the domain. First run prompts Keychain once —
#    click "Always Allow" when macOS asks about "Chrome Safe Storage".
mkdir -p tests/motion/cookies
npx tsx tests/motion/decrypt-chrome-cookies.mts \
  --profile "Profile 3" \
  --domain amazon.com \
  --out tests/motion/cookies/amazon.com.json

# 3. Run — run.sh auto-picks cookies by hostname.
./tests/motion/run.sh https://www.amazon.com 20
```

Cookie JSONs are gitignored.

## Interpreting results

`meanMotion` — average per-frame pixel difference after scroll frames are
masked. Lower is better. `0.0` means the page was visually static.

`maxMotion` — largest single-frame delta. A high max with a low mean often
means one big layout shift or popup, not ongoing animation.

`heatmap.png` — cumulative max-over-time of inter-frame differences. Shows
*where* on the page motion happened. Safe to open (it's a still image).

`motion.csv` — per-frame `(t, motion)` if you want to plot.

## Gotchas

- Amazon (and similar) serve different pages on different visits — lazy
  loading, A/B tests, time-of-day content. Expect run-to-run variance of
  ~0.5 on `meanMotion`. Run 3–5× before concluding a change helped or hurt.
- Scroll masking assumes the video timeline starts at `newPage()`. If you
  change `record.mts`, keep the `tVideoStart` anchor correct or the scroll
  mask will drift.
- The `ref` worktree at `/tmp/still-motion-ref-wt` is reused across runs.
  Delete it if you want a clean checkout.
