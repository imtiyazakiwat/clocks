# Clocks share page

The page every Clocks join link opens. It is hosted at
**https://clocks-share.pages.dev/** (Cloudflare Pages), and Clocks uses that
address unless Settings → Mobile Screen Share has another Share page URL.

- **Computer** (Windows, macOS, Linux): shares its screen from Chrome, Edge or
  Firefox. Nothing is installed.
- **iPhone/iPad**: shares from Safari where supported (iOS 27 or later).
- **Android**: browsers can't share the screen, so the page opens the Clocks
  Share app, or offers to download it (`/clocks-share.apk`).

## How it works

1. In Clocks, open the shared screen panel and click **Generate link**.
2. The link looks like `https://clocks-share.pages.dev/#u=<LiveKit URL>&t=<token>`.
   The token is in the `#` fragment, which browsers never send to the web
   host. The page removes it from the address bar as soon as it loads.
3. The page explains what will be shared. When the user clicks "Share my
   screen", the browser's own picker asks which screen, window or tab to share.
4. The video goes to Clocks through your LiveKit server, the same path the
   phone uses. Sharing stops when the user clicks Stop (or the browser's
   "Stop sharing" bar), when Clocks clicks End, or when Clocks closes.

## Deploy

```sh
export CLOUDFLARE_API_TOKEN=...   # token with the "Cloudflare Pages: Edit" permission
npm run web-share:deploy -- path/to/clocks-share.apk
```

This builds the page (`npm run web-share:build`, output in `web-share/dist`)
and deploys it to the `clocks-share` Pages project's production branch
(`main`), which is what https://clocks-share.pages.dev/ serves. Each
deployment replaces the whole site, so pass the Android app every time (the
debug APK from the "Build desktop app" workflow's `clocks-share-android`
artifact), or `--no-apk` to leave it out.

Cloudflare Pages serves files of at most 25 MiB and the APK is larger, so the
script stores it as parts under `/apk/`, listed in `/apk-manifest.json`, and
the Pages Function in `functions/clocks-share.apk.js` streams them back as one
file. Response headers (no Referer, no framing) are in `public/_headers`.

Instead of `CLOUDFLARE_API_TOKEN`, wrangler also accepts `CLOUDFLARE_API_KEY`
with `CLOUDFLARE_EMAIL`. Set `CLOUDFLARE_ACCOUNT_ID` when the credentials
reach more than one account.

## Host your own copy

Any HTTPS static host works (browsers only allow screen sharing on secure
pages, so a plain `http://192.168.x.x` address will not). Serve the files in
`web-share/dist`, then paste the page address into Clocks → Settings → Mobile
Screen Share → **Share page URL** and click "Save and test". The Android
download needs `functions/clocks-share.apk.js`, which only runs on Cloudflare
Pages.

Cloudflare quick tunnel addresses (`*.trycloudflare.com`) are not accepted:
they change every time the tunnel restarts, so saved links stop working.

## Local testing

`npm run web-share:dev` serves the page at `http://localhost:4173/`, which
browsers treat as secure. Set that as the Share page URL to try sharing from the
same computer that runs Clocks. Another laptop cannot reach your `localhost`, so
use a hosted copy for that.
