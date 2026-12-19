import { useCallback, useEffect, useRef, useState } from "react";
import { fetchLogs, fetchWorkshops } from "../api";
import { formatShortCode } from "../lib/crypto";

export default function DashboardPage({ isOnline }) {
  const [workshops, setWorkshops] = useState([]);
  const [selectedWorkshopId, setSelectedWorkshopId] = useState("");
  const [logs, setLogs] = useState([]);
  const [loading, setLoading] = useState(true);
  const [logsLoading, setLogsLoading] = useState(false);
  const [error, setError] = useState("");

  const selectedWorkshopIdRef = useRef(selectedWorkshopId);
  selectedWorkshopIdRef.current = selectedWorkshopId;

  const loadDashboard = useCallback(async (overrideWorkshopId = null) => {
    setLoading(true);
    setError("");
    try {
      const ws = await fetchWorkshops();
      setWorkshops(ws);

      const candidateId =
        overrideWorkshopId || selectedWorkshopIdRef.current || ws[0]?.id || "";
      const resolvedId = ws.some((w) => w.id === candidateId)
        ? candidateId
        : ws[0]?.id || "";

      setSelectedWorkshopId(resolvedId);

      if (resolvedId) {
        const ls = await fetchLogs(60, resolvedId);
        setLogs(ls);
      } else {
        setLogs([]);
      }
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

  const handleSelectWorkshop = useCallback(
    async (nextWorkshopId) => {
      if (!nextWorkshopId || nextWorkshopId === selectedWorkshopId) return;
      setSelectedWorkshopId(nextWorkshopId);
      if (!isOnline) return;
      setLogsLoading(true);
      setError("");
      try {
        const ls = await fetchLogs(60, nextWorkshopId);
        setLogs(ls);
      } catch (err) {
        setError(
          err?.response?.data?.message ||
            "Could not load check-in logs for selected workshop."
        );
      } finally {
        setLogsLoading(false);
      }
    },
    [isOnline, selectedWorkshopId]
  );

  const isWorkshopFull = (w) =>
    Boolean(w && (w.isFull ?? w.issuedCount >= w.capacity));

  const selectedWorkshop =
    workshops.find((w) => w.id === selectedWorkshopId) || workshops[0] || null;
  const isSelectedFull = isWorkshopFull(selectedWorkshop);

  const issuedCount = selectedWorkshop?.issuedCount ?? 0;
  const checkedInCount = selectedWorkshop?.checkedInCount ?? 0;
  const remainingPending =
    selectedWorkshop?.remainingCount ?? Math.max(0, issuedCount - checkedInCount);
  const duplicateBlockedCount = selectedWorkshop?.duplicateBlockedCount ?? 0;

  return (
    <div className="page-grid">
      <div className="dashboard-header">
        <div>
          <h2>Fest Check-In Overview</h2>
          <p className="muted-sm">
            Real-time workshop-wise attendance & gate audit log.
          </p>
        </div>
        <div className="dashboard-controls">
          <div className="dashboard-workshop-select">
            <label htmlFor="dashboard-workshop">Workshop</label>
            <select
              id="dashboard-workshop"
              value={selectedWorkshop?.id || ""}
              onChange={(e) => handleSelectWorkshop(e.target.value)}
              disabled={workshops.length === 0 || loading}
            >
              {workshops.length === 0 && (
                <option value="">Loading workshops...</option>
              )}
              {workshops.map((w) => (
                <option key={w.id} value={w.id}>
                  {w.name} ({w.room})
                  {isWorkshopFull(w) ? " — FULL" : ""}
                </option>
              ))}
            </select>
          </div>
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => loadDashboard(selectedWorkshop?.id || null)}
            disabled={!isOnline || loading}
          >
            {loading ? "Refreshing..." : "Refresh Dashboard"}
          </button>
        </div>
      </div>

      {error && <div className="inline-error">{error}</div>}

      {/* Selected Workshop KPIs */}
      {selectedWorkshop && (
        <div className="selected-workshop-banner">
          <span className="eyebrow">SELECTED WORKSHOP METRICS</span>
          <div className="selected-workshop-title">
            <strong>{selectedWorkshop.name}</strong>
            <span className="muted-sm">
              {selectedWorkshop.room} · Capacity {selectedWorkshop.capacity}
            </span>
            {isSelectedFull && (
              <span className="pill pill-conflict">Seats Full</span>
            )}
          </div>
        </div>
      )}

      <div className="kpi-grid">
        <div className="panel kpi-card">
          <span className="detail-label">Total Passes Issued</span>
          <strong className={`kpi-value ${isSelectedFull ? "text-red" : ""}`}>
            {issuedCount}
            {selectedWorkshop && (
              <span className="kpi-sub"> / {selectedWorkshop.capacity}</span>
            )}
          </strong>
        </div>
        <div className="panel kpi-card">
          <span className="detail-label">Total Checked In</span>
          <strong className="kpi-value text-green">{checkedInCount}</strong>
        </div>
        <div className="panel kpi-card">
          <span className="detail-label">Remaining Pending</span>
          <strong className="kpi-value">{remainingPending}</strong>
        </div>
        <div className="panel kpi-card">
          <span className="detail-label">Duplicate Attempts Blocked</span>
          <strong className="kpi-value text-red">{duplicateBlockedCount}</strong>
        </div>
      </div>

      {/* Workshop-wise Breakdown Cards */}
      <div className="workshop-grid">
        {workshops.map((w) => {
          const pct = w.issuedCount
            ? Math.round((w.checkedInCount / w.issuedCount) * 100)
            : 0;
          const remaining =
            w.remainingCount ?? Math.max(0, w.issuedCount - w.checkedInCount);
          const duplicates = w.duplicateBlockedCount ?? 0;
          const isSelected = w.id === selectedWorkshop?.id;
          const isFull = isWorkshopFull(w);

          return (
            <button
              key={w.id}
              type="button"
              className={`panel workshop-card workshop-card-btn ${
                isSelected ? "workshop-card-active" : ""
              }`}
              onClick={() => handleSelectWorkshop(w.id)}
            >
              <div className="workshop-top">
                <div>
                  <h3>{w.name}</h3>
                  <p className="muted-sm">{w.room}</p>
                </div>
                <div className="workshop-badges">
                  {isFull && <span className="pill pill-conflict">Full</span>}
                  <span className="pill pill-valid">{pct}% in</span>
                </div>
              </div>
              <div className="progress-track">
                <div className="progress-fill" style={{ width: `${pct}%` }} />
              </div>
              <div className="workshop-kpi-grid">
                <div className="workshop-kpi-item">
                  <span className="detail-label">Passes Issued</span>
                  <strong className={isFull ? "text-red" : ""}>
                    {w.issuedCount} <span className="muted-sm">/ {w.capacity}</span>
                  </strong>
                </div>
                <div className="workshop-kpi-item">
                  <span className="detail-label">Checked In</span>
                  <strong className="text-green">{w.checkedInCount}</strong>
                </div>
                <div className="workshop-kpi-item">
                  <span className="detail-label">Remaining Pending</span>
                  <strong>{remaining}</strong>
                </div>
                <div className="workshop-kpi-item">
                  <span className="detail-label">Duplicates Blocked</span>
                  <strong className={duplicates > 0 ? "text-red" : ""}>
                    {duplicates}
                  </strong>
                </div>
              </div>
            </button>
          );
        })}
      </div>

      {/* Audit Log */}
      <section className="panel">
        <div className="section-head">
          <h3>
            Gate Check-In & Sync Audit Log
            {selectedWorkshop ? ` — ${selectedWorkshop.name}` : ""}
          </h3>
          <span className="muted-sm">
            {logsLoading ? "Loading..." : `Latest ${logs.length} events`}
          </span>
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
                    No check-in events recorded for this workshop yet.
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
