/**
 * Share page: the one link Clocks hands out for every device.
 *
 *  - Computer (Windows, macOS, Linux): shares the screen from the browser.
 *  - iPhone/iPad: shares from Safari where supported (iOS 27 or later).
 *  - Android: browsers can't share the screen at all, so the page hands the
 *    link to the Clocks Share app, or offers to download it.
 *
 * Link format: https://<this page>#u=<LiveKit wss URL>&t=<token>
 * The token sits in the fragment, which browsers never send to the host.
 */
import {
  Room,
  RoomEvent,
  ScreenSharePresets,
  Track,
  type RemoteParticipant,
} from "livekit-client";

/** Must match DESKTOP_IDENTITY in src-tauri/src/mobile_share.rs. */
const DESKTOP_IDENTITY = "clocks-desktop";
/** Android app package and link scheme (mobile/android). */
const ANDROID_PACKAGE = "com.clocks.share";

const ua = navigator.userAgent;
const isAndroid = /Android/i.test(ua);
// iPadOS reports itself as a Mac; touch support gives it away.
const isIOS =
  /iPhone|iPad|iPod/i.test(ua) ||
  (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);

interface JoinLink {
  serverUrl: string;
  token: string;
}

type State =
  | { kind: "idle"; message?: string }
  | { kind: "ready"; link: JoinLink; message?: string }
  | { kind: "connecting" }
  | { kind: "sharing" }
  | { kind: "ended"; message: string }
  | { kind: "unsupported"; message: string }
  /** Android: hand the link to the app. `noApp` once Chrome reports it isn't installed. */
  | { kind: "android"; link: JoinLink; noApp: boolean };

const $ = <T extends HTMLElement>(id: string) =>
  document.getElementById(id) as T;

const ui = {
  title: $("title"),
  detail: $("detail"),
  paste: $("paste"),
  linkInput: $<HTMLInputElement>("link-input"),
  useLink: $<HTMLButtonElement>("use-link"),
  consent: $("consent"),
  share: $<HTMLButtonElement>("share"),
  cancel: $<HTMLButtonElement>("cancel"),
  active: $("active"),
  stop: $<HTMLButtonElement>("stop"),
  android: $("android"),
  openApp: $<HTMLAnchorElement>("open-app"),
};

/**
 * Chrome intent link: opens the Clocks Share app with the join link if it is
 * installed, otherwise comes back to this page with `noapp=1`.
 */
const androidAppUrl = (link: JoinLink) => {
  const query = `u=${encodeURIComponent(link.serverUrl)}&t=${encodeURIComponent(link.token)}`;
  const fallback = `${location.origin}${location.pathname}#${query}&noapp=1`;
  return (
    `intent://join?${query}#Intent;scheme=clocks-share;package=${ANDROID_PACKAGE};` +
    `S.browser_fallback_url=${encodeURIComponent(fallback)};end`
  );
};

let state: State = { kind: "idle" };
let current: { room: Room; stream: MediaStream } | null = null;

/** Accepts this page's link, the Android `clocks-share://` link, or just the query part. */
const parseLink = (text: string): JoinLink | null => {
  const trimmed = text.trim();
  const start = trimmed.search(/[?#]u=/);
  if (start < 0) return null;
  const params = new URLSearchParams(trimmed.slice(start + 1).split(/\s/)[0]);
  const serverUrl = params.get("u")?.trim();
  const token = params.get("t")?.trim();
  if (!serverUrl || !token) return null;
  if (!serverUrl.startsWith("wss://") || token.split(".").length !== 3) {
    return null;
  }
  try {
    if (!new URL(serverUrl).host) return null;
  } catch {
    return null;
  }
  return { serverUrl, token };
};

const errorMessage = (e: unknown) =>
  e instanceof Error ? e.message : String(e ?? "Something went wrong");

const setState = (next: State) => {
  state = next;
  render();
};

const render = () => {
  const show = (
    paste: boolean,
    consent: boolean,
    active: boolean,
    android = false
  ) => {
    ui.paste.hidden = !paste;
    ui.consent.hidden = !consent;
    ui.active.hidden = !active;
    ui.android.hidden = !android;
  };

  switch (state.kind) {
    case "idle":
      ui.title.textContent = "Share your screen with Clocks";
      ui.detail.textContent =
        state.message ??
        "In Clocks, click › → Generate link, then open that link here or paste it below.";
      show(true, false, false);
      break;
    case "ready": {
      const host = new URL(state.link.serverUrl).host;
      ui.title.textContent = "Share your screen?";
      ui.detail.textContent =
        (state.message ? `${state.message}\n\n` : "") +
        "Clocks on the other device will see what you choose to share until you stop. Only video is shared, no audio.\n\n" +
        `${isIOS ? "Safari" : "Your browser"} will ask what to share next.\n\n` +
        `Server: ${host}`;
      show(false, true, false);
      break;
    }
    case "connecting":
      ui.title.textContent = "Connecting…";
      ui.detail.textContent = "";
      show(false, false, true);
      break;
    case "sharing":
      ui.title.textContent = "Sharing your screen";
      ui.detail.textContent =
        "The other device can see what you picked. Stop here or with your browser's \"Stop sharing\" control.";
      show(false, false, true);
      break;
    case "ended":
      ui.title.textContent = "Sharing stopped";
      ui.detail.textContent = state.message;
      show(true, false, false);
      break;
    case "unsupported":
      ui.title.textContent = "Screen sharing isn't available here";
      ui.detail.textContent = state.message;
      show(false, false, false);
      break;
    case "android":
      ui.openApp.href = androidAppUrl(state.link);
      if (state.noApp) {
        ui.title.textContent = "Install Clocks Share to share this phone";
        ui.detail.textContent =
          "The Clocks Share app isn't installed. Android browsers can't share the screen, so this needs the app.\n\n" +
          "Download and install it, then tap \"Open in Clocks Share app\".";
      } else {
        ui.title.textContent = "Opening Clocks Share…";
        ui.detail.textContent =
          "Sharing from an Android phone uses the Clocks Share app. If it doesn't open by itself, tap the button below.";
      }
      show(false, false, false, true);
      break;
  }
  ui.detail.hidden = !ui.detail.textContent;
};

const stop = (message: string) => {
  const session = current;
  if (!session) return;
  current = null;
  session.stream.getTracks().forEach((t) => t.stop());
  session.room.removeAllListeners();
  void session.room.disconnect();
  setState({ kind: "ended", message });
};

const share = async (link: JoinLink) => {
  // Ask for the screen first: browsers only allow it right after a click,
  // and connecting to the server first could take longer than that window.
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({
      // Cap at 1080p: full Retina/4K frames are slow to encode and to send
      // while the connection is still ramping up.
      video: {
        frameRate: { ideal: 15, max: 30 },
        width: { max: 1920 },
        height: { max: 1080 },
        displaySurface: "monitor",
      },
      audio: false,
    });
  } catch (e) {
    const cancelled = e instanceof DOMException && e.name === "NotAllowedError";
    setState({
      kind: "ready",
      link,
      message: cancelled ? "Sharing was cancelled." : errorMessage(e),
    });
    return;
  }

  const track = stream.getVideoTracks()[0];
  if (!track) {
    stream.getTracks().forEach((t) => t.stop());
    setState({ kind: "ready", link, message: "No video was captured." });
    return;
  }
  // Favour sharp text over smooth motion.
  track.contentHint = "detail";

  const room = new Room();
  current = { room, stream };
  setState({ kind: "connecting" });

  track.addEventListener("ended", () => stop("You stopped sharing."));
  room
    .on(RoomEvent.ParticipantDisconnected, (p: RemoteParticipant) => {
      if (p.identity === DESKTOP_IDENTITY) {
        stop("The other computer ended the session.");
      }
    })
    .on(RoomEvent.Disconnected, () => stop("Disconnected from the session."));

  try {
    await room.connect(link.serverUrl, link.token, { autoSubscribe: false });
    if (current?.room !== room) return;

    // Don't share into a room that Clocks has already left.
    const desktopPresent = [...room.remoteParticipants.values()].some(
      (p) => p.identity === DESKTOP_IDENTITY
    );
    if (!desktopPresent) {
      stop("This link is no longer active. Generate a new one in Clocks.");
      return;
    }

    await room.localParticipant.publishTrack(track, {
      source: Track.Source.ScreenShare,
      name: "screen",
      simulcast: false,
      screenShareEncoding: ScreenSharePresets.h1080fps15.encoding,
    });
    if (current?.room === room) setState({ kind: "sharing" });
  } catch (e) {
    stop(`Could not connect: ${errorMessage(e)}`);
  }
};

const offer = (text: string) => {
  const link = parseLink(text);
  if (!link) {
    setState({
      kind: state.kind === "ended" ? "ended" : "idle",
      message: "That is not a valid Clocks share link.",
    });
    return;
  }
  if (isAndroid) {
    const noApp = new URLSearchParams(text.slice(text.indexOf("#") + 1)).get("noapp") === "1";
    setState({ kind: "android", link, noApp });
    // Try the app right away; the button covers browsers that need a tap.
    if (!noApp) location.href = androidAppUrl(link);
    return;
  }
  if (!navigator.mediaDevices?.getDisplayMedia) {
    setState({ kind: "unsupported", message: unsupportedMessage() });
    return;
  }
  setState({ kind: "ready", link });
};

const unsupportedMessage = () =>
  isIOS
    ? "Sharing an iPhone or iPad screen from Safari needs iOS 27 or later. Update the device, or share from an Android phone or a computer."
    : "This browser can't share its screen. Use Chrome, Edge or Firefox on a computer.";

ui.useLink.addEventListener("click", () => offer(ui.linkInput.value));
ui.linkInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") offer(ui.linkInput.value);
});
ui.share.addEventListener("click", () => {
  if (state.kind === "ready") void share(state.link);
});
ui.cancel.addEventListener("click", () => setState({ kind: "idle" }));
ui.stop.addEventListener("click", () => stop("You stopped sharing."));

const init = () => {
  if (!window.isSecureContext) {
    setState({
      kind: "unsupported",
      message: "Open this page over https:// to share your screen.",
    });
    return;
  }
  const fromUrl = location.hash.length > 1 ? location.hash : "";
  // Remove the token from the address bar and history.
  if (fromUrl) history.replaceState(null, "", location.pathname + location.search);

  // Android always goes through the app, so it doesn't need getDisplayMedia.
  if (!isAndroid && !navigator.mediaDevices?.getDisplayMedia) {
    setState({ kind: "unsupported", message: unsupportedMessage() });
    return;
  }

  if (fromUrl) offer(fromUrl);
  else render();
};

init();
