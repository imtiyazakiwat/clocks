# Clocks share page (computers)

A static web page that lets a Windows, macOS or Linux computer share its screen
with Clocks, the same way the Android app does for phones. Nothing is installed
on the sharing computer: it opens a link in Chrome, Edge or Firefox.

## How it works

1. In Clocks, click `›` → Generate link → **Computer** → Copy browser link.
2. The link looks like `https://<your host>/#u=<LiveKit URL>&t=<token>`. The
   token is in the `#` fragment, which browsers never send to the web host.
   The page removes it from the address bar as soon as it loads.
3. The page explains what will be shared. When the user clicks "Share my
   screen", the browser's own picker asks which screen, window or tab to share.
4. The video goes to Clocks through your LiveKit server, the same path the
   phone uses. Sharing stops when the user clicks Stop (or the browser's
   "Stop sharing" bar), when Clocks clicks End, or when Clocks closes.

## Build

```sh
npm run web-share:build     # outputs web-share/dist
```

## Host it (HTTPS is required)

Browsers only allow screen sharing on secure pages, so the page must be served
over `https://`. A plain `http://192.168.x.x` address on your network will not
work. Any static host works; it only serves the files in `web-share/dist`:

- **Netlify Drop**: drag the `web-share/dist` folder onto https://app.netlify.com/drop.
- **Cloudflare Pages** or **Vercel**: upload or deploy the `web-share/dist` folder.
- **GitHub Pages** on your own repository: publish `web-share/dist`.

Then open Clocks → Dev Space → Settings → Mobile Screen Share, paste the page
address into **Share page URL** (for example `https://clocks-share.netlify.app/`)
and click "Save and test".

## Local testing

`npm run web-share:dev` serves the page at `http://localhost:4173/`, which
browsers treat as secure. Set that as the Share page URL to try sharing from the
same computer that runs Clocks. Another laptop cannot reach your `localhost`, so
use a hosted copy for that.
