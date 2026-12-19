import { useCallback, useEffect, useState } from "react";
import { fetchLogs, fetchWorkshops } from "../api";
import { formatShortCode } from "../lib/crypto";

export default function DashboardPage({ isOnline }) {
  const [workshops, setWorkshops] = useState([]);
  const [logs, setLogs] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  const loadDashboard = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const [ws, ls] = await Promise.all([fetchWorkshops(), fetchLogs(60)]);
      setWorkshops(ws);
      setLogs(ls);
    } catch (err) {
      setError(
        err?.response?.data?.message ||
          "Could not load dashboard metrics (server unreachable or offline)."
      );
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (isOnline) {
      loadDashboard();
    }
  }, [isOnline, loadDashboard]);

  const totalIssued = workshops.reduce((acc, w) => acc + w.issuedCount, 0);
  const totalCheckedIn = workshops.reduce((acc, w) => acc + w.checkedInCount, 0);
  const conflictCount = logs.filter((l) => l.verdict === "ALREADY_USED").length;

  return (
    <div className="page-grid">
      <div className="dashboard-header">
        <div>
          <h2>Fest Check-In Overview</h2>
          <p className="muted-sm">
            Real-time attendance across all 4 technical workshops & gate audit log.
          </p>
        </div>
        <button
          type="button"
          className="btn btn-secondary"
          onClick={loadDashboard}
          disabled={!isOnline || loading}
        >
          {loading ? "Refreshing..." : "Refresh Dashboard"}
        </button>
      </div>

      {error && <div className="inline-error">{error}</div>}

      {/* Top KPIs */}
      <div className="kpi-grid">
        <div className="panel kpi-card">
          <span className="detail-label">Total Passes Issued</span>
          <strong className="kpi-value">{totalIssued}</strong>
        </div>
        <div className="panel kpi-card">
          <span className="detail-label">Total Checked In</span>
          <strong className="kpi-value text-green">{totalCheckedIn}</strong>
        </div>
        <div className="panel kpi-card">
          <span className="detail-label">Remaining Pending</span>
          <strong className="kpi-value">{Math.max(0, totalIssued - totalCheckedIn)}</strong>
        </div>
        <div className="panel kpi-card">
          <span className="detail-label">Duplicate Attempts Blocked</span>
          <strong className="kpi-value text-red">{conflictCount}</strong>
        </div>
      </div>

      {/* 4 Workshop Cards */}
      <div className="workshop-grid">
        {workshops.map((w) => {
          const pct = w.issuedCount
            ? Math.round((w.checkedInCount / w.issuedCount) * 100)
            : 0;
          return (
            <div key={w.id} className="panel workshop-card">
              <div className="workshop-top">
                <div>
                  <h3>{w.name}</h3>
                  <p className="muted-sm">{w.room}</p>
                </div>
                <span className="pill pill-valid">{pct}% in</span>
              </div>
              <div className="progress-track">
                <div className="progress-fill" style={{ width: `${pct}%` }} />
              </div>
              <div className="workshop-stats">
                <span>
                  Checked In: <strong>{w.checkedInCount}</strong>
                </span>
                <span>
                  Issued: <strong>{w.issuedCount}</strong> / {w.capacity}
                </span>
              </div>
            </div>
          );
        })}
      </div>

      {/* Audit Log */}
      <section className="panel">
        <div className="section-head">
          <h3>Gate Check-In & Sync Audit Log</h3>
          <span className="muted-sm">Latest {logs.length} events</span>
        </div>

        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Time</th>
                <th>Gate</th>
                <th>Student / Pass</th>
                <th>Source</th>
                <th>Verdict</th>
                <th>Details</th>
              </tr>
            </thead>
            <tbody>
              {logs.length === 0 ? (
                <tr>
                  <td colSpan="6" className="muted-sm center-cell">
                    No check-in events recorded yet.
                  </td>
                </tr>
              ) : (
                logs.map((log) => (
                  <tr key={log.id}>
                    <td>{new Date(log.scannedAt).toLocaleTimeString()}</td>
                    <td>
                      <strong>{log.gateId}</strong>
                    </td>
                    <td>
                      {log.studentName || "Unknown"}{" "}
                      {log.passCode && (
                        <code className="code-badge">
                          {formatShortCode(log.passCode)}
                        </code>
                      )}
                    </td>
                    <td>
                      <span
                        className={`pill ${
                          log.source === "OFFLINE_SYNC"
                            ? "pill-offline"
                            : "pill-online"
                        }`}
                      >
                        {log.source}
                      </span>
                    </td>
                    <td>
                      <span
                        className={`pill ${
                          log.verdict === "ACCEPTED"
                            ? "pill-valid"
                            : log.verdict === "WRONG_WORKSHOP"
                            ? "pill-offline"
                            : "pill-conflict"
                        }`}
                      >
                        {log.verdict}
                      </span>
                    </td>
                    <td className="muted-sm">{log.details || "—"}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
