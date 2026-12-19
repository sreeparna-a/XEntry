import { useEffect, useState } from "react";
import { BrowserRouter, Navigate, NavLink, Route, Routes } from "react-router-dom";
import GatePage from "./pages/GatePage";
import IssuePage from "./pages/IssuePage";
import DashboardPage from "./pages/DashboardPage";
import { getPendingQueue, getRosterMeta } from "./lib/db";
import {
  AUTO_REFRESH_INTERVAL_MS,
  computeNextRefreshDelay,
  getLastRosterSyncMs,
  refreshOfflineRoster,
  subscribeOfflineSync,
  syncOfflinePendingQueue,
} from "./lib/offlineSync";

function App() {
  const [browserOnline, setBrowserOnline] = useState(
    typeof navigator !== "undefined" ? navigator.onLine : true
  );
  const [simulateOffline, setSimulateOffline] = useState(false);
  const [pendingCount, setPendingCount] = useState(0);

  const isOnline = browserOnline && !simulateOffline;

  useEffect(() => {
    const handleOnline = () => setBrowserOnline(true);
    const handleOffline = () => setBrowserOnline(false);

    window.addEventListener("online", handleOnline);
    window.addEventListener("offline", handleOffline);

    const refreshPendingCount = () => {
      getPendingQueue()
        .then((q) => setPendingCount(q.length))
        .catch(() => {});
    };

    refreshPendingCount();
    const unsubscribe = subscribeOfflineSync(refreshPendingCount);

    return () => {
      window.removeEventListener("online", handleOnline);
      window.removeEventListener("offline", handleOffline);
      unsubscribe();
    };
  }, []);

  // App-wide background offline cache refresh (every 1 minute) + pending queue sync.
  // Runs regardless of which page the user is on so offline mode is always ready.
  useEffect(() => {
    if (!isOnline) return;

    let cancelled = false;
    let timerId = null;
    let consecutiveErrors = 0;

    const clearTimer = () => {
      if (timerId !== null) {
        clearTimeout(timerId);
        timerId = null;
      }
    };

    const runCycle = async () => {
      if (cancelled) return;
      try {
        await syncOfflinePendingQueue();
      } catch {
        // Keep pending events in IndexedDB and retry next cycle
      }

      try {
        await refreshOfflineRoster({ force: false });
        consecutiveErrors = 0;
      } catch {
        consecutiveErrors = Math.min(consecutiveErrors + 1, 4);
      }

      if (!cancelled && document.visibilityState !== "hidden") {
        clearTimer();
        timerId = setTimeout(runCycle, computeNextRefreshDelay(consecutiveErrors));
      }
    };

    const handleVisibilityChange = async () => {
      if (cancelled) return;
      if (document.visibilityState === "hidden") {
        clearTimer();
        return;
      }

      // Tab became visible again: refresh immediately if cache is missing or stale (> 1 min)
      const meta = await getRosterMeta().catch(() => null);
      const isStale =
        !meta?.publicKey ||
        Date.now() - getLastRosterSyncMs() >= AUTO_REFRESH_INTERVAL_MS;

      if (isStale) {
        runCycle();
      } else {
        clearTimer();
        const remaining = Math.max(
          2000,
          AUTO_REFRESH_INTERVAL_MS - (Date.now() - getLastRosterSyncMs())
        );
        timerId = setTimeout(runCycle, remaining);
      }
    };

    if (document.visibilityState !== "hidden") {
      runCycle();
    }

    document.addEventListener("visibilitychange", handleVisibilityChange);

    return () => {
      cancelled = true;
      clearTimer();
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, [isOnline]);

  return (
    <BrowserRouter>
      <div className="app-shell">
        <header className="topbar no-print">
          <div className="brand">
            <span className="brand-mark">X</span>
            <div>
              <strong>XEntry</strong>
              <span className="brand-sub">Campus Event Pass & Check-In Desk</span>
            </div>
          </div>

          <nav className="nav-links">
            <NavLink
              to="/gate"
              className={({ isActive }) => `nav-link ${isActive ? "active" : ""}`}
            >
              Gate Scanner
              {pendingCount > 0 && <span className="nav-badge">{pendingCount}</span>}
            </NavLink>
            <NavLink
              to="/issue"
              className={({ isActive }) => `nav-link ${isActive ? "active" : ""}`}
            >
              Issue Passes
            </NavLink>
            <NavLink
              to="/dashboard"
              className={({ isActive }) => `nav-link ${isActive ? "active" : ""}`}
            >
              Dashboard
            </NavLink>
          </nav>

          <div className="status-controls">
            <span className={`net-pill ${isOnline ? "online" : "offline"}`}>
              <span className="net-dot" />
              {isOnline
                ? "Online"
                : simulateOffline
                ? "Offline (Simulated)"
                : "Offline"}
            </span>
            <button
              type="button"
              className={`btn btn-sm ${simulateOffline ? "btn-warning" : "btn-ghost"}`}
              onClick={() => setSimulateOffline((v) => !v)}
              title="Toggle simulated hall Wi-Fi drop for quick offline demo"
            >
              {simulateOffline ? "Reconnect Wi-Fi" : "Simulate Offline"}
            </button>
          </div>
        </header>

        <main className="main-content">
          <Routes>
            <Route
              path="/gate"
              element={
                <GatePage
                  isOnline={isOnline}
                  onPendingCountChange={setPendingCount}
                />
              }
            />
            <Route path="/issue" element={<IssuePage isOnline={isOnline} />} />
            <Route
              path="/dashboard"
              element={<DashboardPage isOnline={isOnline} />}
            />
            <Route path="*" element={<Navigate to="/gate" replace />} />
          </Routes>
        </main>
      </div>
    </BrowserRouter>
  );
}

export default App;
