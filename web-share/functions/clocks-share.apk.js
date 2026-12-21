/**
 * GET /clocks-share.apk: the Clocks Share Android app, offered by the share
 * page when the app isn't installed.
 *
 * Cloudflare Pages serves files of at most 25 MiB and the APK is larger, so
 * scripts/deploy.mjs stores it as parts under /apk/ and lists them in
 * /apk-manifest.json. This Pages Function streams the parts back as one file.
 */
const APK_TYPE = "application/vnd.android.package-archive";

const notPublished = () =>
  new Response("The Android app has not been published yet.", {
    status: 404,
    headers: { "Content-Type": "text/plain; charset=utf-8" },
  });

/** Pages answers unknown paths with index.html, so a missing file looks like HTML. */
const isAsset = (response) =>
  response.ok && !(response.headers.get("Content-Type") ?? "").includes("text/html");

export async function onRequest({ request, env, waitUntil }) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response("Method not allowed", {
      status: 405,
      headers: { Allow: "GET, HEAD" },
    });
  }

  const origin = new URL(request.url).origin;
  const manifestResponse = await env.ASSETS.fetch(`${origin}/apk-manifest.json`);
  if (!isAsset(manifestResponse)) return notPublished();
  let manifest;
  try {
    manifest = await manifestResponse.json();
  } catch {
    return notPublished();
  }
  if (!Number.isSafeInteger(manifest.size) || !Array.isArray(manifest.parts)) {
    return notPublished();
  }

  const headers = {
    "Content-Type": APK_TYPE,
    "Content-Disposition": 'attachment; filename="clocks-share.apk"',
    "Content-Length": String(manifest.size),
    "Cache-Control": "public, max-age=300",
    "X-Content-Type-Options": "nosniff",
  };
  if (request.method === "HEAD") return new Response(null, { headers });

  // Exactly manifest.size bytes, so the download has a length and progress.
  const { readable, writable } = new FixedLengthStream(manifest.size);
  waitUntil(
    (async () => {
      for (const part of manifest.parts) {
        const response = await env.ASSETS.fetch(`${origin}${part}`);
        if (!isAsset(response) || !response.body) throw new Error(`Missing ${part}`);
        await response.body.pipeTo(writable, { preventClose: true });
      }
      await writable.close();
    })().catch((error) => writable.abort(error))
  );
  return new Response(readable, { headers });
}
