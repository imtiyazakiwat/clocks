import React from "react";
import ReactDOM from "react-dom/client";
import "./global.css";
import { getCurrentWindow } from "@tauri-apps/api/window";

const currentWindow = getCurrentWindow();
const windowLabel = currentWindow.label;
const root = ReactDOM.createRoot(
  document.getElementById("root") as HTMLElement
);

// Each window loads only what it renders. The screen capture overlay opens
// one window per monitor, so it must not parse the whole app (charts, video,
// markdown, speech) every time.
if (windowLabel.startsWith("capture-overlay-")) {
  const monitorIndex = parseInt(windowLabel.split("-")[2], 10) || 0;
  import("./components/Overlay").then(({ default: Overlay }) => {
    // Render overlay without providers
    root.render(
      <React.StrictMode>
        <Overlay monitorIndex={monitorIndex} />
      </React.StrictMode>
    );
  });
} else {
  Promise.all([import("./contexts"), import("./routes")]).then(
    ([{ AppProvider, ThemeProvider }, { default: AppRoutes }]) => {
      root.render(
        <React.StrictMode>
          <ThemeProvider>
            <AppProvider>
              <AppRoutes />
            </AppProvider>
          </ThemeProvider>
        </React.StrictMode>
      );
    }
  );
}
