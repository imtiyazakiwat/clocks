import { invoke } from "@tauri-apps/api/core";

/**
 * The hosted share page (web-share/ on Cloudflare Pages), used when Settings
 * has no Share page URL. Keep in sync with src-tauri/src/mobile_share.rs.
 */
export const DEFAULT_WEB_SHARE_URL = "https://clocks-share.pages.dev/";

/** LiveKit server settings as seen by the webview. The API secret stays in Rust. */
export interface MobileShareConfig {
  url: string;
  apiKey: string;
  hasSecret: boolean;
  /** Self-hosted copy of web-share/; null means DEFAULT_WEB_SHARE_URL. */
  webShareUrl: string | null;
}

export interface MobileShareSession {
  room: string;
  serverUrl: string;
  desktopToken: string;
  /** `clocks-share://join?...` link that opens the Android companion app. */
  joinLink: string;
  /** `https://...#u=...&t=...` share page link, for every device. */
  webLink: string;
  /** Unix seconds after which the join link stops working. */
  linkExpiresAt: number;
}

export const getMobileShareConfig = () =>
  invoke<MobileShareConfig | null>("mobile_share_get_config");

/** Pass an empty `apiSecret` to keep the stored secret. */
export const saveMobileShareConfig = (
  url: string,
  apiKey: string,
  apiSecret: string,
  webShareUrl: string
) =>
  invoke<MobileShareConfig>("mobile_share_save_config", {
    url,
    apiKey,
    apiSecret: apiSecret || null,
    webShareUrl: webShareUrl || null,
  });

export const clearMobileShareConfig = () =>
  invoke<void>("mobile_share_clear_config");

export const testMobileShareConnection = () =>
  invoke<void>("mobile_share_test_connection");

export const startMobileShareSession = () =>
  invoke<MobileShareSession>("mobile_share_start_session");

export const endMobileShareSession = (room: string) =>
  invoke<void>("mobile_share_end_session", { room });

export const errorMessage = (error: unknown): string =>
  typeof error === "string"
    ? error
    : error instanceof Error
    ? error.message
    : "Something went wrong";
