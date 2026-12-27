# Publishing Still to the Chrome Web Store

Everything the submission needs lives in this directory. `listing.md` is the
copy-paste source for every text field; this file is the order of operations.

## Build the upload zip

```bash
npm run store:package        # → dist/still-chrome-<version>.zip
```

The store requires `manifest.json` at the **zip root**, not nested inside a
folder — the script zips the contents of `web-extension/`, checks the manifest
parses, and syntax-checks each script before packing. It prints the archive
listing so you can confirm `manifest.json` is at the top level.

## Regenerate screenshots

```bash
npm run store:screenshots    # → store/chrome/screenshots/*.png (1280×800)
```

Runs headless Chromium only — nothing paints to a display. It generates the
demo page's animated GIFs with ffmpeg into `store/chrome/.build/` (gitignored,
so no animated asset is ever committed), captures the demo page with and
without the extension loaded, and composes the labelled comparison.

Requires `ffmpeg` on PATH.

## Submit an update

Still is already published, so every release is an update to the existing item:
https://chromewebstore.google.com/detail/ookcnmccoemedgdijboonafcfhbmoiec

1. Merge `PRIVACY.md` changes to `main` first. The listing's privacy policy link
   points at that file, and Google compares it with the disclosures.
2. Make sure `"version"` in `web-extension/manifest.json` is higher than the
   published version, then run `npm run store:package`.
3. Open the [Developer Dashboard](https://chrome.google.com/webstore/devconsole)
   with the Google account that owns the listing, and open **Still**. Do not use
   **Add new item**: that makes a second listing that existing users never get.
4. **Package** → **Upload new package** → the zip from `dist/`.
5. **Store listing** — paste the text from `listing.md` and replace the
   screenshots.
6. **Privacy** — paste the single purpose and one justification per permission,
   set the data-use answers, and check the privacy policy URL. All are in
   `listing.md`. `webRequest` is new since version 1.0, so it needs its
   justification.
7. **Submit for review.**

## What to expect from review

Broad host permissions (`<all_urls>`) plus `webRequest` put this item in the
manual review lane rather than the fast automated one. Typical turnaround is a
few days; two to three weeks happens. The justification text matters — reviewers
reject vague answers like "needed for the extension to work", which is why the
strings in `listing.md` each name the one feature the permission serves.

If it is rejected, the notice names the specific policy section. Fix, bump
`version` in `manifest.json`, rebuild the zip, resubmit — the review clock
restarts.

## Note on the other stores

The same `web-extension/` directory is the source for all targets: Safari via
`npm run convert:ios` / `convert:macos` (see the repo README for the tag-driven
App Store release flow), and Firefox via addons.mozilla.org, which accepts the
same zip but reviews `webRequest` under its own rules.
