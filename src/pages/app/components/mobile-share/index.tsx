import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { QRCodeSVG } from "qrcode.react";
import {
  CheckIcon,
  CopyIcon,
  LaptopIcon,
  LoaderCircleIcon,
  MonitorSmartphoneIcon,
  RefreshCwIcon,
  SmartphoneIcon,
  XIcon,
} from "lucide-react";
import { Button, Card } from "@/components";
import { useCopyToClipboard, type UseMobileShare } from "@/hooks";
import {
  getMobileShareConfig,
  setMobilePanelLayout,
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

type Device = "phone" | "computer";

const JoinLinks = ({
  session,
  onNewLink,
}: {
  session: MobileShareSession;
  onNewLink: () => void;
}) => {
  const [device, setDevice] = useState<Device>("phone");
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

  return (
    <div className="flex flex-col items-center gap-3 text-center">
      <div className="flex gap-1 rounded-xl border border-input/50 p-1">
        <Button
          size="sm"
          variant={device === "phone" ? "default" : "ghost"}
          onClick={() => setDevice("phone")}
        >
          <SmartphoneIcon className="h-4 w-4" /> Phone
        </Button>
        <Button
          size="sm"
          variant={device === "computer" ? "default" : "ghost"}
          onClick={() => setDevice("computer")}
        >
          <LaptopIcon className="h-4 w-4" /> Computer
        </Button>
      </div>

      {device === "phone" ? (
        <>
          <div className="rounded-lg bg-white p-3">
            <QRCodeSVG value={session.joinLink} size={192} level="L" />
          </div>
          <p className="text-xs text-muted-foreground">
            Scan with the Clocks Share app on your Android phone, or send the
            link to the phone and open it there.
          </p>
          <div className="flex gap-2">
            <CopyButton text={session.joinLink} label="Copy app link" />
            {newLinkButton}
          </div>
        </>
      ) : session.webLink ? (
        <>
          <LaptopIcon className="h-10 w-10 text-muted-foreground" />
          <p className="text-xs text-muted-foreground">
            Send this link to the other computer and open it in Chrome, Edge or
            Firefox. It asks which screen, window or tab to share. Nothing
            needs to be installed.
          </p>
          <div className="flex gap-2">
            <CopyButton text={session.webLink} label="Copy browser link" />
            {newLinkButton}
          </div>
        </>
      ) : (
        <>
          <p className="text-xs text-muted-foreground">
            To share from a computer, host the share page from the web-share
            folder and add its address under Settings → Mobile Screen Share →
            Share page URL.
          </p>
          <Button size="sm" onClick={openSettings}>
            Open settings
          </Button>
        </>
      )}

      <p className="text-[11px] text-muted-foreground">
        Links work until {until}.
      </p>
    </div>
  );
};

export const MobileSharePanel = ({ share }: { share: UseMobileShare }) => {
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
          Generate a link, open it on an Android phone or another computer, and
          approve screen sharing there. Only the screen is shared, with no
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
          <MonitorSmartphoneIcon className="h-4 w-4 shrink-0" />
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
      </div>
      <div className="flex flex-1 min-h-0 items-center justify-center px-2 pb-2">
        {body}
      </div>
    </Card>
  );
};
