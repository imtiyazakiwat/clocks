import { useEffect, useState } from "react";
import { Button, Header, Input, Label } from "@/components";
import {
  clearMobileShareConfig,
  errorMessage,
  getMobileShareConfig,
  saveMobileShareConfig,
  testMobileShareConnection,
} from "@/lib/mobile-share";

type Notice = { kind: "ok" | "error"; text: string } | null;

export const MobileShareSettings = ({ className }: { className?: string }) => {
  const [url, setUrl] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [apiSecret, setApiSecret] = useState("");
  const [hasSecret, setHasSecret] = useState(false);
  const [webShareUrl, setWebShareUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice>(null);

  useEffect(() => {
    getMobileShareConfig()
      .then((cfg) => {
        if (!cfg) return;
        setUrl(cfg.url);
        setApiKey(cfg.apiKey);
        setHasSecret(cfg.hasSecret);
        setWebShareUrl(cfg.webShareUrl ?? "");
      })
      .catch((e) => setNotice({ kind: "error", text: errorMessage(e) }));
  }, []);

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setNotice(null);
    try {
      await action();
    } catch (e) {
      setNotice({ kind: "error", text: errorMessage(e) });
    } finally {
      setBusy(false);
    }
  };

  const save = () =>
    run(async () => {
      const cfg = await saveMobileShareConfig(
        url,
        apiKey,
        apiSecret,
        webShareUrl
      );
      setUrl(cfg.url);
      setWebShareUrl(cfg.webShareUrl ?? "");
      setHasSecret(cfg.hasSecret);
      setApiSecret("");
      await testMobileShareConnection();
      setNotice({ kind: "ok", text: "Saved. Connected to LiveKit." });
    });

  const remove = () =>
    run(async () => {
      await clearMobileShareConfig();
      setUrl("");
      setApiKey("");
      setApiSecret("");
      setHasSecret(false);
      setWebShareUrl("");
      setNotice({ kind: "ok", text: "Removed." });
    });

  return (
    <div id="mobile-screen-share" className={`space-y-3 ${className ?? ""}`}>
      <Header
        title="Mobile Screen Share"
        description="View the screen of an Android phone or another computer in the panel next to the main bar. Video travels through your own LiveKit server (LiveKit Cloud or self-hosted)."
        isMainTitle
      />
      <div className="space-y-1">
        <Label htmlFor="ms-url" className="text-sm font-medium">
          LiveKit URL
        </Label>
        <Input
          id="ms-url"
          placeholder="wss://your-project.livekit.cloud"
          value={url}
          onChange={(e) => setUrl(e.target.value)}
        />
      </div>
      <div className="space-y-1">
        <Label htmlFor="ms-key" className="text-sm font-medium">
          API key
        </Label>
        <Input
          id="ms-key"
          value={apiKey}
          onChange={(e) => setApiKey(e.target.value)}
        />
      </div>
      <div className="space-y-1">
        <Label htmlFor="ms-secret" className="text-sm font-medium">
          API secret
        </Label>
        <Input
          id="ms-secret"
          type="password"
          placeholder={hasSecret ? "Saved. Leave empty to keep it." : ""}
          value={apiSecret}
          onChange={(e) => setApiSecret(e.target.value)}
        />
        <p className="text-xs text-muted-foreground">
          Stored only on this computer and used to sign short-lived room
          tokens. It is never sent to the phone.
        </p>
      </div>
      <div className="space-y-1">
        <Label htmlFor="ms-web" className="text-sm font-medium">
          Share page URL (for computers, optional)
        </Label>
        <Input
          id="ms-web"
          placeholder="https://you.github.io/clocks-share/"
          value={webShareUrl}
          onChange={(e) => setWebShareUrl(e.target.value)}
        />
        <p className="text-xs text-muted-foreground">
          Where you host the browser share page from the web-share folder.
          Needed to share from a Windows, Mac or Linux computer; phones use the
          Android app instead.
        </p>
      </div>
      <div className="flex items-center gap-2">
        <Button size="sm" onClick={save} disabled={busy || !url || !apiKey}>
          Save and test
        </Button>
        {hasSecret ? (
          <Button size="sm" variant="ghost" onClick={remove} disabled={busy}>
            Remove
          </Button>
        ) : null}
        {notice ? (
          <span
            className={`text-xs ${
              notice.kind === "ok" ? "text-green-500" : "text-destructive"
            }`}
          >
            {notice.text}
          </span>
        ) : null}
      </div>
    </div>
  );
};
