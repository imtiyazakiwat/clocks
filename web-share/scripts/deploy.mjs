#!/usr/bin/env node
/**
 * Builds the share page and deploys it to Cloudflare Pages, project
 * "clocks-share" (https://clocks-share.pages.dev/, the app's default Share
 * page URL).
 *
 *   npm run web-share:deploy -- path/to/clocks-share.apk
 *   npm run web-share:deploy -- --no-apk
 *
 * Each deployment replaces the whole site, so pass the Android app every
 * time; --no-apk deploys without it (its download link then answers 404).
 * The APK is published at /clocks-share.apk. Pages serves files of at most
 * 25 MiB, so it is stored as parts under /apk/, listed in /apk-manifest.json,
 * and functions/clocks-share.apk.js joins them.
 *
 * Credentials come from the environment, as wrangler reads them:
 * CLOUDFLARE_API_TOKEN (a token with the "Cloudflare Pages: Edit"
 * permission), or CLOUDFLARE_API_KEY together with CLOUDFLARE_EMAIL. Set
 * CLOUDFLARE_ACCOUNT_ID when the credentials reach more than one account.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PROJECT = "clocks-share";
/** The project's production branch: deploying to it updates clocks-share.pages.dev. */
const PRODUCTION_BRANCH = "main";
/** Under Cloudflare Pages' 25 MiB limit per file. */
const PART_SIZE = 20 * 1024 * 1024;

const webShare = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const root = path.resolve(webShare, "..");
const dist = path.join(webShare, "dist");

const run = (command, args, cwd) =>
  execFileSync(command, args, {
    cwd,
    stdio: "inherit",
    // npm and npx are .cmd files on Windows.
    shell: process.platform === "win32",
  });

const arg = process.argv[2];
if (!arg) {
  console.error(
    "Pass the Clocks Share APK to publish with the page, or --no-apk.\n" +
      "  npm run web-share:deploy -- path/to/clocks-share.apk"
  );
  process.exit(1);
}

run("npm", ["run", "web-share:build"], root);

if (arg === "--no-apk") {
  console.log("Deploying without the Android app: /clocks-share.apk will answer 404.");
} else {
  const apk = readFileSync(arg);
  const sha256 = createHash("sha256").update(apk).digest("hex");
  mkdirSync(path.join(dist, "apk"), { recursive: true });
  const parts = [];
  for (let offset = 0; offset < apk.length; offset += PART_SIZE) {
    const name = `clocks-share-${sha256.slice(0, 16)}.part${parts.length}`;
    writeFileSync(path.join(dist, "apk", name), apk.subarray(offset, offset + PART_SIZE));
    parts.push(`/apk/${name}`);
  }
  writeFileSync(
    path.join(dist, "apk-manifest.json"),
    JSON.stringify({ size: apk.length, sha256, parts }, null, 2)
  );
  console.log(`Android app: ${apk.length} bytes in ${parts.length} parts, sha256 ${sha256}`);
}

// Run from web-share/ so wrangler also deploys web-share/functions.
run(
  "npx",
  [
    "--yes",
    "wrangler@4",
    "pages",
    "deploy",
    "dist",
    "--project-name",
    PROJECT,
    "--branch",
    PRODUCTION_BRANCH,
    "--commit-dirty=true",
  ],
  webShare
);
