import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import { QRCodeSVG } from "qrcode.react";
import {
  CheckIcon,
  ChevronLeftIcon,
  CopyIcon,
  LoaderCircleIcon,
  MonitorSmartphoneIcon,
  RefreshCwIcon,
  XIcon,
} from "lucide-react";
import { Button, Card, DragButton } from "@/components";
import { useCopyToClipboard, type UseMobileShare } from "@/hooks";
import {
  getMobileShareConfig,
  getPanelSize,
  setMobilePanelLayout,
  subscribePanelSize,
  type MobileShareSession,
} from "@/lib/mobile-share";
import type { RemoteVideoTrack } from "livekit-client";

const openSettings = () => {
  invoke("open_dashboard").catch((e) =>
    console.error("Failed to open dashboard:", e)
  );
};

/** Plays the shared screen and widens the panel for landscape (computer) screens. */
const SharedVideo = ({ track }: { track: RemoteVideoTrack }) => {
  const videoRef = useRef<HTMLVideoElement>(null);
  const [hasPicture, setHasPicture] = useState(false);

  useEffect(() => {
    const el = videoRef.current;
    if (!el) return;
    setHasPicture(false);
    track.attach(el);
    const onResize = () => {
      if (!el.videoWidth || !el.videoHeight) return;
      setHasPicture(true);
      void setMobilePanelLayout(
        el.videoWidth > el.videoHeight ? "landscape" : "portrait"
      );
    };
    el.addEventListener("resize", onResize);
    el.addEventListener("loadedmetadata", onResize);
    el.addEventListener("playing", onResize);
    return () => {
      el.removeEventListener("resize", onResize);
      el.removeEventListener("loadedmetadata", onResize);
      el.removeEventListener("playing", onResize);
      track.detach(el);
    };
  }, [track]);

  return (
    <div className="relative h-full w-full">
      <video
        ref={videoRef}
        autoPlay
        playsInline
        muted
        className="h-full w-full rounded-lg bg-black object-contain"
      />
      {hasPicture ? null : (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 text-white/80">
          <LoaderCircleIcon className="h-6 w-6 animate-spin" />
          <span className="text-xs">Starting video…</span>
        </div>
      )}
    </div>
  );
};

const CopyButton = ({ text, label }: { text: string; label: string }) => {
  const { isCopied, handleCopy } = useCopyToClipboard({ text });
  return (
    <Button size="sm" variant="outline" onClick={handleCopy}>
      {isCopied ? (
        <CheckIcon className="h-4 w-4" />
      ) : (
        <CopyIcon className="h-4 w-4" />
      )}
      {isCopied ? "Copied" : label}
    </Button>
  );
};

/**
 * The join link is long (it carries a signed token), so the QR code is dense.
 * Draw it as large as the panel allows, with the standard 4-module quiet
 * zone, so phone cameras can resolve it.
 */
const JoinQrCode = ({ value }: { value: string }) => {
  const panel = useSyncExternalStore(subscribePanelSize, getPanelSize);
  const size = Math.round(Math.min(320, Math.max(200, panel.width - 56)));
  return (
    <div className="rounded-lg bg-white p-1">
      <QRCodeSVG value={value} size={size} level="L" marginSize={4} />
    </div>
  );
};

/**
 * One link for every device. With a share page configured it is the page's
 * https link, which opens the Android app when installed, or shares from the
 * browser on a computer or an iPhone. Without one, only the Android app link.
 */
const JoinLinks = ({
  session,
  onNewLink,
}: {
  session: MobileShareSession;
  onNewLink: () => void;
}) => {
  const [expired, setExpired] = useState(
    Date.now() / 1000 >= session.linkExpiresAt
  );

  useEffect(() => {
    const ms = session.linkExpiresAt * 1000 - Date.now();
    if (ms <= 0) return;
    const timer = setTimeout(() => setExpired(true), ms);
    return () => clearTimeout(timer);
  }, [session.linkExpiresAt]);

  const newLinkButton = (
    <Button size="sm" variant="ghost" onClick={onNewLink}>
      <RefreshCwIcon className="h-4 w-4" /> New link
    </Button>
  );

  if (expired) {
    return (
      <div className="flex flex-col items-center gap-3 text-center">
        <p className="text-sm text-muted-foreground">
          This link has expired. Generate a new one to connect a device.
        </p>
        {newLinkButton}
      </div>
    );
  }

  const until = new Date(session.linkExpiresAt * 1000).toLocaleTimeString(
    [],
    { hour: "2-digit", minute: "2-digit" }
  );
  const link = session.webLink ?? session.joinLink;

  return (
    <div className="flex flex-col items-center gap-3 text-center">
      <JoinQrCode value={link} />
      {session.webLink ? (
        <p className="text-xs text-muted-foreground">
          Scan or open this link on the device that will share its screen. An
          Android phone opens the Clocks Share app (or offers to download it),
          an iPhone opens Safari (iOS 27 or later), and a computer opens its
          browser.
        </p>
      ) : (
        <p className="text-xs text-muted-foreground">
          This link opens the Clocks Share app on Android. To also share from
          an iPhone or a computer, add a Share page URL under{" "}
          <button className="underline" onClick={openSettings}>
            Settings → Mobile Screen Share
          </button>
          .
        </p>
      )}
      <div className="flex gap-2">
        <CopyButton text={link} label="Copy link" />
        {newLinkButton}
      </div>
      <p className="text-[11px] text-muted-foreground">
        Link works until {until}.
      </p>
    </div>
  );
};

export const MobileSharePanel = ({
  share,
  onBack,
}: {
  share: UseMobileShare;
  /** Set in the screen-only view: returns to the AI chat. */
  onBack?: () => void;
}) => {
  const { status, session, videoTrack, phoneConnected, error, start, stop } =
    share;
  const [configured, setConfigured] = useState<boolean | null>(null);

  // Re-checked each time the panel opens, so settings saved in the dashboard apply.
  useEffect(() => {
    getMobileShareConfig()
      .then((cfg) => setConfigured(!!cfg?.hasSecret))
      .catch(() => setConfigured(false));
  }, []);

  // Back to the narrow panel whenever nothing is being shown.
  useEffect(() => {
    if (!videoTrack) void setMobilePanelLayout("portrait");
  }, [videoTrack]);

  const statusText =
    status === "live"
      ? "Live"
      : status === "waiting"
      ? phoneConnected
        ? "Device connected"
        : "Waiting for a device"
      : status === "starting"
      ? "Connecting…"
      : "";

  let body: React.ReactNode;
  if (configured === null) {
    body = null;
  } else if (!configured) {
    body = (
      <div className="flex flex-col items-center gap-3 text-center">
        <p className="text-sm text-muted-foreground">
          Add your LiveKit server in Dev Space → Settings → Mobile Screen Share
          to start.
        </p>
        <Button size="sm" onClick={openSettings}>
          Open settings
        </Button>
      </div>
    );
  } else if (status === "live" && videoTrack) {
    body = <SharedVideo track={videoTrack} />;
  } else if (status === "waiting" && session) {
    body = phoneConnected ? (
      <p className="text-sm text-muted-foreground text-center">
        Device connected. Waiting for it to start sharing…
      </p>
    ) : (
      <JoinLinks session={session} onNewLink={start} />
    );
  } else if (status === "starting") {
    body = <LoaderCircleIcon className="h-6 w-6 animate-spin" />;
  } else {
    body = (
      <div className="flex flex-col items-center gap-3 text-center">
        <MonitorSmartphoneIcon className="h-8 w-8 text-muted-foreground" />
        <p className="text-sm text-muted-foreground">
          Generate a link, open it on an Android phone, an iPhone or another
          computer, and approve screen sharing there. Only the screen is shared, with no
          audio.
        </p>
        {error ? <p className="text-xs text-destructive">{error}</p> : null}
        <Button size="sm" onClick={start}>
          Generate link
        </Button>
      </div>
    );
  }

  return (
    <Card className="h-full w-full min-w-0 flex flex-col gap-2 p-2 overflow-hidden">
      <div className="flex items-center justify-between gap-2 px-1">
        <div className="flex min-w-0 items-center gap-2">
          {onBack ? (
            <Button
              size="sm"
              variant="outline"
              className="shrink-0"
              onClick={onBack}
              title="Back to the AI chat"
            >
              <ChevronLeftIcon className="h-4 w-4" /> Back
            </Button>
          ) : (
            <MonitorSmartphoneIcon className="h-4 w-4 shrink-0" />
          )}
          <span className="truncate text-sm font-medium">Shared screen</span>
          {statusText ? (
            <span
              className={`text-xs ${
                status === "live" ? "text-green-500" : "text-muted-foreground"
              }`}
            >
              {statusText}
            </span>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {session ? (
            <Button
              size="sm"
              variant="ghost"
              onClick={stop}
              title="End session and disconnect the device"
            >
              <XIcon className="h-4 w-4" /> End
            </Button>
          ) : null}
          {/* The bar (and its move handle) is hidden in the screen-only view. */}
          {onBack ? <DragButton /> : null}
        </div>
      </div>
      <div className="flex flex-1 min-h-0 items-center justify-center px-2 pb-2">
        {body}
      </div>
    </Card>
  );
};
