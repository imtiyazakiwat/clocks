import { Card, Updater, DragButton, CustomCursor, Button } from "@/components";
import {
  SystemAudio,
  Completion,
  AudioVisualizer,
  StatusIndicator,
} from "./components";
import { MobileSharePanel, ResizableFrame } from "./components";
import {
  useApp,
  useMobileShare,
  useClickThrough,
  refreshHitRegions,
} from "@/hooks";
import { useApp as useAppContext } from "@/contexts";
import {
  ChevronLeftIcon,
  ChevronRightIcon,
  ClockIcon,
  Columns2Icon,
} from "lucide-react";
import { useEffect, useState } from "react";
import {
  BAR_WIDTH,
  POPOVER_BOUNDARY_ID,
  setMobilePanelOpen,
} from "@/lib/mobile-share";
import { invoke } from "@tauri-apps/api/core";
import { ErrorBoundary } from "react-error-boundary";
import { ErrorLayout } from "@/layouts";
import { getPlatform } from "@/lib";

type ViewMode = "chat" | "screen" | "both";

const VIEW_MODES: {
  mode: ViewMode;
  title: string;
  Icon: typeof ChevronLeftIcon;
}[] = [
  { mode: "chat", title: "Show AI answer only", Icon: ChevronLeftIcon },
  { mode: "both", title: "Show AI answer and shared screen", Icon: Columns2Icon },
  { mode: "screen", title: "Show shared screen only", Icon: ChevronRightIcon },
];

const App = () => {
  const { isHidden, systemAudio } = useApp();
  // Clicks on the empty, transparent parts of this window reach the apps below.
  useClickThrough();
  const { customizable } = useAppContext();
  const platform = getPlatform();
  // The session lives here so closing the panel doesn't disconnect the phone.
  const mobileShare = useMobileShare();
  // "chat": AI answer card only. "screen": shared screen only. "both": side by side.
  const [viewMode, setViewModeState] = useState<ViewMode>("chat");
  const mobilePanelOpen = viewMode !== "chat";

  // The panel mounts after the window has already resized, so re-measure the
  // clickable regions once React has rendered the new layout. Otherwise the
  // panel can stay click-through until something else changes size.
  useEffect(() => {
    refreshHitRegions();
  }, [viewMode]);

  // Where "Back" returns to from the screen-only view.
  const [returnMode, setReturnMode] = useState<Exclude<ViewMode, "screen">>(
    "chat"
  );

  const changeViewMode = async (next: ViewMode) => {
    if (next === viewMode) return;
    if (next === "screen" && viewMode !== "screen") setReturnMode(viewMode);
    await setMobilePanelOpen(next !== "chat", next === "screen");
    setViewModeState(next);
  };

  const screenOnly = viewMode === "screen";

  const openDashboard = async () => {
    try {
      await invoke("open_dashboard");
    } catch (error) {
      console.error("Failed to open dashboard:", error);
    }
  };

  return (
    <ErrorBoundary
      fallbackRender={() => {
        return <ErrorLayout isCompact />;
      }}
      resetKeys={["app-error"]}
      onReset={() => {
        console.log("Reset");
      }}
    >
      <div
        data-passthrough
        className={`w-screen h-screen flex overflow-hidden ${
          mobilePanelOpen ? "justify-start" : "justify-center"
        } items-start gap-2 ${
          isHidden ? "hidden pointer-events-none" : ""
        }`}
      >
        {/* Hidden, not unmounted, in the screen-only view, so the AI chat keeps
            its state and shortcuts keep working. */}
        <Card
          className={`${
            mobilePanelOpen ? "shrink-0" : "w-full"
          } flex flex-row items-center gap-2 p-2 ${screenOnly ? "hidden" : ""}`}
          style={mobilePanelOpen ? { width: BAR_WIDTH } : undefined}
          aria-hidden={screenOnly}
        >
          <SystemAudio {...systemAudio} />
          {systemAudio?.capturing ? (
            <div className="flex flex-row items-center gap-2 justify-between w-full">
              <div className="flex flex-1 items-center gap-2">
                <AudioVisualizer isRecording={systemAudio?.capturing} />
              </div>
              <div className="flex !w-fit items-center gap-2">
                <StatusIndicator
                  setupRequired={systemAudio.setupRequired}
                  error={systemAudio.error}
                  isProcessing={systemAudio.isProcessing}
                  isAIProcessing={systemAudio.isAIProcessing}
                  capturing={systemAudio.capturing}
                />
              </div>
            </div>
          ) : null}

          <div
            className={`${
              systemAudio?.capturing
                ? "hidden w-full fade-out transition-all duration-300"
                : "w-full flex flex-row gap-2 items-center"
            }`}
          >
            <Completion
              isHidden={isHidden}
              showResponse={viewMode !== "screen"}
            />
            <Button
              size={"icon"}
              className="cursor-pointer"
              title="Open Dev Space"
              onClick={openDashboard}
            >
              <ClockIcon className="h-4 w-4" />
            </Button>
          </div>

          <Updater />
          <div className="flex shrink-0 items-center gap-0.5 rounded-xl border p-0.5">
            {VIEW_MODES.map(({ mode, title, Icon }) => (
              <Button
                key={mode}
                size={"icon"}
                variant={viewMode === mode ? "default" : "ghost"}
                className="relative size-7 cursor-pointer"
                title={title}
                aria-pressed={viewMode === mode}
                onClick={() => changeViewMode(mode)}
              >
                <Icon className="h-4 w-4" />
                {mode === "screen" && mobileShare.status === "live" ? (
                  <span
                    aria-hidden
                    className="absolute right-0.5 top-0.5 size-1.5 rounded-full bg-green-500"
                  />
                ) : null}
              </Button>
            ))}
          </div>
          <DragButton />
        </Card>
        {mobilePanelOpen ? (
          <>
            {/* Popovers stay inside this column so they never cover the panel. */}
            {screenOnly ? null : (
              <div
                id={POPOVER_BOUNDARY_ID}
                aria-hidden
                className="pointer-events-none fixed left-0 top-0 h-screen"
                style={{ width: BAR_WIDTH }}
              />
            )}
            <ResizableFrame>
              <MobileSharePanel
                share={mobileShare}
                onBack={
                  screenOnly ? () => changeViewMode(returnMode) : undefined
                }
              />
            </ResizableFrame>
          </>
        ) : null}
        {customizable.cursor.type === "invisible" && platform !== "linux" ? (
          <CustomCursor />
        ) : null}
      </div>
    </ErrorBoundary>
  );
};

export default App;
