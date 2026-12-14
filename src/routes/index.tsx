import { lazy, Suspense } from "react";
import { BrowserRouter as Router, Routes, Route } from "react-router-dom";
import { DashboardLayout } from "@/layouts";

// Each page loads when first shown. The main bar window never needs the
// dashboard pages (charts, chat history, settings), and the dashboard does
// not need the bar's audio and screen share code.
const App = lazy(() => import("@/pages/app"));
const Dashboard = lazy(() => import("@/pages/dashboard"));
const Chats = lazy(() => import("@/pages/chats"));
const ViewChat = lazy(() => import("@/pages/chats/components/View"));
const SystemPrompts = lazy(() => import("@/pages/system-prompts"));
const Settings = lazy(() => import("@/pages/settings"));
const DevSpace = lazy(() => import("@/pages/dev"));
const Shortcuts = lazy(() => import("@/pages/shortcuts"));
const Audio = lazy(() => import("@/pages/audio"));
const Screenshot = lazy(() => import("@/pages/screenshot"));
const Responses = lazy(() => import("@/pages/responses"));

export default function AppRoutes() {
  return (
    <Router>
      {/* Pages load from local files in a few ms; no visible fallback. */}
      <Suspense fallback={null}>
        <Routes>
          <Route path="/" element={<App />} />
          <Route element={<DashboardLayout />}>
            <Route path="/dashboard" element={<Dashboard />} />
            <Route path="/chats" element={<Chats />} />
            <Route path="/system-prompts" element={<SystemPrompts />} />
            <Route path="/chats/view/:conversationId" element={<ViewChat />} />
            <Route path="/shortcuts" element={<Shortcuts />} />
            <Route path="/screenshot" element={<Screenshot />} />
            <Route path="/settings" element={<Settings />} />
            <Route path="/audio" element={<Audio />} />
            <Route path="/responses" element={<Responses />} />
            <Route path="/dev-space" element={<DevSpace />} />
          </Route>
        </Routes>
      </Suspense>
    </Router>
  );
}
