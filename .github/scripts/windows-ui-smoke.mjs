// UI checks for the Windows smoke test (.github/workflows/windows-smoke.yml).
//
// The workflow starts the installed app with
// WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=<port>, which
// opens WebView2's DevTools protocol on localhost. This script uses it to
// click through the app like a user and fails when the app's UI thread stops
// answering. Tauri handles IPC calls on that thread, so a call that never
// returns means the app is frozen.
//
// Usage: node windows-ui-smoke.mjs <bar | ready | dashboard-opened>
//   bar               open the dashboard from the bar button, toggle it, switch view modes
//   ready             wait until the main window is up and its shortcuts are registered
//   dashboard-opened  after the dashboard shortcut was pressed: check it opened and nothing froze
// Exit codes: 0 pass, 1 fail, 2 could not check (inconclusive, not a freeze).
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

const PORT = process.env.CDP_PORT ?? "9222";
/** DevTools may listen on IPv4 or IPv6 loopback; the first that answers is kept. */
const HOSTS = ["127.0.0.1", "[::1]"];
const OUT_DIR = process.env.SMOKE_OUT ?? "smoke-artifacts";
const IPC_TIMEOUT_MS = 10_000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const log = (message) => console.log(`[ui-smoke] ${message}`);

class Inconclusive extends Error {}

/** One DevTools connection to a page (a webview). */
class Page {
  static async connect(url) {
    const ws = new WebSocket(url);
    await new Promise((resolve, reject) => {
      ws.addEventListener("open", resolve, { once: true });
      ws.addEventListener("error", () => reject(new Error("WebSocket error")), {
        once: true,
      });
    });
    return new Page(ws);
  }

  constructor(ws) {
    this.ws = ws;
    this.nextId = 0;
    this.pending = new Map();
    ws.addEventListener("message", (event) => {
      const msg = JSON.parse(event.data);
      const waiter = this.pending.get(msg.id);
      if (!waiter) return;
      this.pending.delete(msg.id);
      if (msg.error) waiter.reject(new Error(msg.error.message));
      else waiter.resolve(msg.result);
    });
  }

  send(method, params = {}, timeoutMs = 15_000) {
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} got no answer in ${timeoutMs} ms`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  /** Evaluates `expression` in the page, awaiting a returned promise. */
  async eval(expression, timeoutMs = 15_000) {
    const result = await this.send(
      "Runtime.evaluate",
      { expression, awaitPromise: true, returnByValue: true },
      timeoutMs
    );
    if (result.exceptionDetails) {
      const details = result.exceptionDetails;
      throw new Error(details.exception?.description ?? details.text);
    }
    return result.result.value;
  }

  /**
   * Calls a Tauri command from this page. Resolves to "ok:<json>",
   * "error:<message>", or "timeout" when the app does not answer.
   */
  invoke(command, args = {}) {
    return this.eval(
      `Promise.race([
        window.__TAURI_INTERNALS__
          .invoke(${JSON.stringify(command)}, ${JSON.stringify(args)})
          .then((v) => "ok:" + JSON.stringify(v ?? null), (e) => "error:" + e),
        new Promise((r) => setTimeout(() => r("timeout"), ${IPC_TIMEOUT_MS})),
      ])`,
      IPC_TIMEOUT_MS + 5_000
    );
  }

  async screenshot(name) {
    try {
      const { data } = await this.send("Page.captureScreenshot", { format: "png" });
      await mkdir(OUT_DIR, { recursive: true });
      await writeFile(path.join(OUT_DIR, name), Buffer.from(data, "base64"));
      log(`saved ${name}`);
    } catch (error) {
      log(`could not save ${name}: ${error.message}`);
    }
  }

  close() {
    this.ws.close();
  }
}

/** What DevTools reported last, printed when a window can't be found. */
let lastSeen = "nothing yet";

/** Finds the webview of a Tauri window by its label ("main", "dashboard"). */
async function findWindow(label, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    let targets = [];
    const errors = [];
    for (const host of HOSTS) {
      try {
        const res = await fetch(`http://${host}:${PORT}/json/list`);
        targets = await res.json();
        HOSTS.splice(0, HOSTS.length, host);
        lastSeen = `${targets.length} target(s) on ${host}: ${targets
          .map((t) => `${t.type} ${t.url}`)
          .join(", ")}`;
        break;
      } catch (error) {
        // DevTools not up yet, or on the other address.
        errors.push(`${host} ${error.cause?.code ?? error.message}`);
        lastSeen = `no answer on port ${PORT} (${errors.join(", ")})`;
      }
    }
    for (const target of targets) {
      if (target.type !== "page" || !target.webSocketDebuggerUrl) continue;
      let page;
      try {
        page = await Page.connect(target.webSocketDebuggerUrl);
        const found = await page.eval(
          "window.__TAURI_INTERNALS__?.metadata?.currentWindow?.label ?? null",
          3_000
        );
        if (found === label) return page;
      } catch {
        // Page still loading, or not a Tauri page.
      }
      page?.close();
    }
    await sleep(500);
  }
  return null;
}

async function waitFor(page, expression, timeoutMs, what) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (await page.eval(`Boolean(${expression})`, 3_000)) return;
    } catch {
      // Page busy or navigating; retry.
    }
    await sleep(250);
  }
  throw new Error(`${what} did not happen within ${timeoutMs / 1000} s`);
}

/** Fails unless the app's UI thread answers a trivial IPC call. */
async function assertResponsive(page, when) {
  const started = Date.now();
  const result = await page.invoke("get_app_version");
  if (!String(result).startsWith("ok:")) {
    throw new Error(`the app's UI thread did not answer ${when} (${result})`);
  }
  log(`UI thread answered ${when} in ${Date.now() - started} ms`);
}

async function invokeOk(page, command, args) {
  const result = await page.invoke(command, args);
  if (result === "timeout") {
    throw new Error(`${command} never returned: the app's UI thread is stuck`);
  }
  if (!String(result).startsWith("ok:")) {
    throw new Error(`${command} failed: ${result}`);
  }
  log(`${command} returned`);
}

const click = (page, selector) =>
  page.eval(
    `(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return false;
      el.click();
      return true;
    })()`
  );

async function clickOrFail(page, selector, what) {
  if (!(await click(page, selector))) throw new Error(`${what} button not found`);
  log(`clicked ${what}`);
}

const DEV_SPACE_BUTTON = 'button[title="Open Dev Space"]';

async function barScenario() {
  const main = await findWindow("main", 90_000);
  if (!main) throw new Inconclusive(`main window never showed up in DevTools (saw ${lastSeen})`);
  await waitFor(main, `document.querySelector('${DEV_SPACE_BUTTON}')`, 30_000, "bar render");
  await assertResponsive(main, "at startup");
  await main.screenshot("1-bar.png");

  // The bar's Dev Space button. Windows creates the dashboard on first open.
  await clickOrFail(main, DEV_SPACE_BUTTON, "Open Dev Space");
  const dashboard = await findWindow("dashboard", 30_000);
  await assertResponsive(main, "after opening the dashboard from the bar button");
  if (!dashboard) throw new Error(`the dashboard window did not open (saw ${lastSeen})`);
  await waitFor(
    dashboard,
    "document.querySelector('#root')?.childElementCount > 0",
    30_000,
    "dashboard render"
  );
  await assertResponsive(dashboard, "from the dashboard");
  await dashboard.screenshot("2-dashboard.png");

  // Hide and show it again, as the shortcut does.
  await invokeOk(main, "toggle_dashboard");
  await invokeOk(main, "toggle_dashboard");
  await assertResponsive(main, "after toggling the dashboard");

  // The view mode buttons resize and move the window. Each step waits for
  // the mode it selects to show as pressed.
  const pressed = (title) => `button[title="${title}"][aria-pressed="true"]`;
  for (const [selector, what, expected] of [
    ['button[title="Show shared screen only"]', "screen-only view", pressed("Show shared screen only")],
    ['button[title="Back to the AI chat"]', "Back", pressed("Show AI answer only")],
    ['button[title="Show AI answer and shared screen"]', "answer + screen view", pressed("Show AI answer and shared screen")],
    ['button[title="Show AI answer only"]', "answer-only view", pressed("Show AI answer only")],
  ]) {
    await clickOrFail(main, selector, what);
    await waitFor(main, `document.querySelector('${expected}')`, 10_000, `the ${what}`);
    await assertResponsive(main, `after the ${what} button`);
  }
  await main.screenshot("3-bar-after-view-modes.png");
}

async function readyScenario() {
  const main = await findWindow("main", 90_000);
  if (!main) throw new Inconclusive(`main window never showed up in DevTools (saw ${lastSeen})`);
  await waitFor(main, `document.querySelector('${DEV_SPACE_BUTTON}')`, 30_000, "bar render");
  await assertResponsive(main, "at startup");
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if ((await main.invoke("check_shortcuts_registered")) === "ok:true") {
      log("global shortcuts registered");
      return;
    }
    await sleep(500);
  }
  throw new Inconclusive("global shortcuts were never registered");
}

async function dashboardOpenedScenario() {
  const main = await findWindow("main", 30_000);
  if (!main) throw new Error(`main window is gone (saw ${lastSeen})`);
  const dashboard = await findWindow("dashboard", 20_000);
  await assertResponsive(main, "after the dashboard shortcut");
  if (!dashboard) {
    throw new Inconclusive(
      "the shortcut did not open the dashboard (the runner may not deliver simulated keys to global hotkeys)"
    );
  }
  await waitFor(
    dashboard,
    "document.querySelector('#root')?.childElementCount > 0",
    30_000,
    "dashboard render"
  );
  await assertResponsive(dashboard, "from the dashboard opened by the shortcut");
  await dashboard.screenshot("4-dashboard-from-shortcut.png");
}

const scenarios = {
  bar: barScenario,
  ready: readyScenario,
  "dashboard-opened": dashboardOpenedScenario,
};

const name = process.argv[2];
const scenario = scenarios[name];
if (!scenario) {
  console.error(`usage: node windows-ui-smoke.mjs <${Object.keys(scenarios).join(" | ")}>`);
  process.exit(1);
}

try {
  await scenario();
  log(`${name}: passed`);
  process.exit(0);
} catch (error) {
  const inconclusive = error instanceof Inconclusive;
  console.error(`[ui-smoke] ${name}: ${inconclusive ? "INCONCLUSIVE" : "FAILED"}: ${error.message}`);
  process.exit(inconclusive ? 2 : 1);
}
