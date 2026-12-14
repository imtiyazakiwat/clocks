import { Card, Updater, DragButton, CustomCursor, Button } from "@/components";
import {
  SystemAudio,
  Completion,
  AudioVisualizer,
  StatusIndicator,
} from "./components";
import { MobileSharePanel, ResizableFrame } from "./components";
import { useApp, useMobileShare, useClickThrough } from "@/hooks";
import { useApp as useAppContext } from "@/contexts";
import { ChevronLeftIcon, ChevronRightIcon, ClockIcon } from "lucide-react";
import { useState } from "react";
import {
  BAR_WIDTH,
  POPOVER_BOUNDARY_ID,
  setMobilePanelOpen,
} from "@/lib/mobile-share";
import { invoke } from "@tauri-apps/api/core";
import { ErrorBoundary } from "react-error-boundary";
import { ErrorLayout } from "@/layouts";
import { getPlatform } from "@/lib";

const App = () => {
  const { isHidden, systemAudio } = useApp();
  // Clicks on the empty, transparent parts of this window reach the apps below.
  useClickThrough();
  const { customizable } = useAppContext();
  const platform = getPlatform();
  // The session lives here so closing the panel doesn't disconnect the phone.
  const mobileShare = useMobileShare();
  const [mobilePanelOpen, setMobilePanelOpenState] = useState(false);

  const toggleMobilePanel = async () => {
    const next = !mobilePanelOpen;
    await setMobilePanelOpen(next);
    setMobilePanelOpenState(next);
  };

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
        className={`w-screen h-screen flex overflow-hidden ${
          mobilePanelOpen ? "justify-start" : "justify-center"
        } items-start gap-2 ${
          isHidden ? "hidden pointer-events-none" : ""
        }`}
      >
        <Card
          className={`${
            mobilePanelOpen ? "shrink-0" : "w-full"
          } flex flex-row items-center gap-2 p-2`}
          style={mobilePanelOpen ? { width: BAR_WIDTH } : undefined}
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
            <Completion isHidden={isHidden} />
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
          <Button
            size={"icon"}
            variant={mobileShare.status === "live" ? "default" : "ghost"}
            className="cursor-pointer"
            title={
              mobilePanelOpen ? "Hide shared screen" : "Show shared screen"
            }
            onClick={toggleMobilePanel}
          >
            {mobilePanelOpen ? (
              <ChevronLeftIcon className="h-4 w-4" />
            ) : (
              <ChevronRightIcon className="h-4 w-4" />
            )}
          </Button>
          <DragButton />
        </Card>
        {mobilePanelOpen ? (
          <>
            {/* Popovers stay inside this column so they never cover the panel. */}
            <div
              id={POPOVER_BOUNDARY_ID}
              aria-hidden
              className="pointer-events-none fixed left-0 top-0 h-screen"
              style={{ width: BAR_WIDTH }}
            />
            <ResizableFrame>
              <MobileSharePanel share={mobileShare} />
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
