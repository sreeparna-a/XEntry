import { useEffect, useState } from "react";
import { BrowserRouter, Navigate, NavLink, Route, Routes } from "react-router-dom";
import GatePage from "./pages/GatePage";
import IssuePage from "./pages/IssuePage";
import DashboardPage from "./pages/DashboardPage";
import { getPendingQueue } from "./lib/db";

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

    getPendingQueue()
      .then((q) => setPendingCount(q.length))
      .catch(() => {});

    return () => {
      window.removeEventListener("online", handleOnline);
      window.removeEventListener("offline", handleOffline);
    };
  }, []);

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
