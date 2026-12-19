import { useCallback, useEffect, useRef, useState } from "react";
import { v4 as uuidv4 } from "uuid";
import QrScanner from "../components/QrScanner";
import { fetchRoster, submitCheckIn, syncOfflineEvents } from "../api";
import {
  formatShortCode,
  normalizeShortCode,
  verifyPassTokenOffline,
} from "../lib/crypto";
import {
  clearSyncHistory,
  enqueueOfflineCheckIn,
  getPassByCode,
  getPassById,
  getPendingQueue,
  getRosterMeta,
  getSyncHistory,
  loadGateConfig,
  markPassUsedLocally,
  mergeRosterIntoDB,
  recordSyncResults,
  removePendingEvents,
  saveGateConfig,
  upsertPassInLocalCache,
} from "../lib/db";

const ROSTER_REFRESH_MS = 30000;

function formatTime(iso) {
  if (!iso) return "—";
  return new Date(iso).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

export default function GatePage({ isOnline, onPendingCountChange }) {
  const initialConfig = loadGateConfig();
  const [gateId, setGateId] = useState(initialConfig.gateId || "Gate-A");
  const [workshopId, setWorkshopId] = useState(initialConfig.workshopId || "");

  const [meta, setMeta] = useState({
    publicKey: null,
    generatedAt: null,
    workshops: [],
    lastRosterRefreshAt: null,
    passCount: 0,
  });
  const [pendingQueue, setPendingQueue] = useState([]);
  const [syncHistory, setSyncHistory] = useState([]);

  const [manualInput, setManualInput] = useState("");
  const [verdict, setVerdict] = useState(null);
  const [processing, setProcessing] = useState(false);
  const [refreshingRoster, setRefreshingRoster] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [rosterError, setRosterError] = useState("");

  const syncingRef = useRef(false);

  const loadLocalState = useCallback(async () => {
    const [m, queue, history] = await Promise.all([
      getRosterMeta(),
      getPendingQueue(),
      getSyncHistory(20),
    ]);
    setMeta(m);
    setPendingQueue(queue);
    setSyncHistory(history);
    onPendingCountChange?.(queue.length);

    if (!workshopId && m.workshops?.length > 0) {
      const firstId = m.workshops[0].id;
      setWorkshopId(firstId);
      saveGateConfig({ gateId, workshopId: firstId });
    }
  }, [gateId, workshopId, onPendingCountChange]);

  const refreshRoster = useCallback(
    async ({ silent = false } = {}) => {
      if (!isOnline) return;
      if (!silent) setRefreshingRoster(true);
      setRosterError("");
      try {
        const roster = await fetchRoster();
        await mergeRosterIntoDB(roster);
        await loadLocalState();
      } catch (err) {
        if (!silent) {
          setRosterError(
            err?.message || "Could not refresh roster from server (using local cache)."
          );
        }
      } finally {
        if (!silent) setRefreshingRoster(false);
      }
    },
    [isOnline, loadLocalState]
  );

  const runSync = useCallback(async () => {
    if (!isOnline || syncingRef.current) return;
    const queue = await getPendingQueue();
    if (queue.length === 0) return;

    syncingRef.current = true;
    setSyncing(true);
    try {
      const response = await syncOfflineEvents({
        gateId: gateId.trim() || "Gate-A",
        events: queue.map((ev) => ({
          clientEventId: ev.clientEventId,
          passId: ev.passId,
          workshopId: ev.workshopId,
          gateId: ev.gateId,
          scannedAt: ev.scannedAt,
        })),
      });

      const results = response.results || [];
      const syncedIds = results.map((r) => r.clientEventId);

      await recordSyncResults(results, response.syncedAt || new Date().toISOString());
      await removePendingEvents(syncedIds);
      await refreshRoster({ silent: true });
      await loadLocalState();
    } catch {
      // keep events in IndexedDB queue and retry on next sync
    } finally {
      syncingRef.current = false;
      setSyncing(false);
    }
  }, [isOnline, gateId, refreshRoster, loadLocalState]);

  // Initial load from IndexedDB + roster fetch if online
  useEffect(() => {
    loadLocalState();
  }, [loadLocalState]);

  // When online: refresh roster immediately, sync any pending queue, and refresh every 30s
  useEffect(() => {
    if (!isOnline) return;

    refreshRoster({ silent: false });
    runSync();

    const interval = setInterval(() => {
      refreshRoster({ silent: true });
      runSync();
    }, ROSTER_REFRESH_MS);

    return () => clearInterval(interval);
  }, [isOnline, refreshRoster, runSync]);

  const handleGateIdChange = (val) => {
    setGateId(val);
    saveGateConfig({ gateId: val, workshopId });
  };

  const handleWorkshopChange = (val) => {
    setWorkshopId(val);
    saveGateConfig({ gateId, workshopId: val });
  };

  const findWorkshopName = (id) =>
    meta.workshops?.find((w) => w.id === id)?.name || "another workshop";

  /**
   * Core Check-In Flow:
   * Step 1: Local validation (Ed25519 signature for QR, IndexedDB roster lookup, workshop match, local used flag)
   * Step 2: If online -> POST /api/checkin (atomic server source of truth), update local cache
   * Step 3: If offline OR request fails/times out -> accept locally, mark used in IndexedDB, enqueue in persistent pendingQueue
   */
  const processCheckIn = useCallback(
    async ({ token = null, rawCode = null }) => {
      if (processing) return;
      const cleanGateId = gateId.trim() || "Gate-A";

      if (!workshopId) {
        setVerdict({
          status: "INVALID",
          title: "SELECT A WORKSHOP",
          subtitle: "Choose which workshop this gate is checking in for.",
        });
        return;
      }

      setProcessing(true);
      const scannedAt = new Date().toISOString();

      try {
        let localPass = null;
        let verifiedPayload = null;
        let cleanCode = null;

        // STEP 1: LOCAL VALIDATION
        if (token) {
          const check = verifyPassTokenOffline(token, meta.publicKey);
          if (!check.valid) {
            setVerdict({
              status: "INVALID",
              title: "INVALID / FORGED PASS",
              subtitle: check.error,
              mode: "LOCAL_CRYPTO",
            });
            return;
          }
          verifiedPayload = check.payload;
          localPass = await getPassById(verifiedPayload.passId);

          // Check workshop directly from signed payload even before roster lookup
          if (verifiedPayload.workshopId !== workshopId) {
            setVerdict({
              status: "WRONG_WORKSHOP",
              title: "WRONG WORKSHOP",
              subtitle: `This pass is for ${findWorkshopName(verifiedPayload.workshopId)}.`,
              studentName: localPass?.studentName,
              rollNo: localPass?.rollNo,
              code: localPass?.code,
            });
            return;
          }
        } else if (rawCode) {
          cleanCode = normalizeShortCode(rawCode);
          if (cleanCode.length !== 8) {
            setVerdict({
              status: "INVALID",
              title: "INVALID CODE FORMAT",
              subtitle: "Short code must be 8 characters (e.g. ABCD-2345).",
            });
            return;
          }
          localPass = await getPassByCode(cleanCode);
        }

        // If found locally, check workshop & local used flag first
        if (localPass) {
          if (localPass.workshopId !== workshopId) {
            setVerdict({
              status: "WRONG_WORKSHOP",
              title: "WRONG WORKSHOP",
              subtitle: `This pass is for ${findWorkshopName(localPass.workshopId)}.`,
              studentName: localPass.studentName,
              rollNo: localPass.rollNo,
              code: localPass.code,
            });
            return;
          }

          if (localPass.usedAt) {
            setVerdict({
              status: "ALREADY_USED",
              title: "BLOCKED · ALREADY USED",
              subtitle: `First checked in at ${formatTime(localPass.usedAt)} by ${
                localPass.usedByGate || "unknown gate"
              }.`,
              studentName: localPass.studentName,
              rollNo: localPass.rollNo,
              code: localPass.code,
              pendingSync: localPass.pendingSync,
            });
            return;
          }
        }

        // STEP 2: IF ONLINE, CALL SERVER ATOMIC CHECK-IN
        if (isOnline) {
          try {
            const clientEventId = uuidv4();
            const serverRes = await submitCheckIn({
              ...(token ? { token } : {}),
              ...(cleanCode ? { code: cleanCode } : {}),
              ...(localPass?.id ? { passId: localPass.id } : {}),
              gateId: cleanGateId,
              workshopId,
              scannedAt,
              clientEventId,
            });

            if (serverRes.pass) {
              await upsertPassInLocalCache(serverRes.pass);
              await loadLocalState();
            }

            if (serverRes.verdict === "ACCEPTED") {
              setVerdict({
                status: "ALLOWED",
                title: "ENTRY ALLOWED",
                subtitle: "Verified & marked used on server.",
                studentName: serverRes.pass?.studentName || localPass?.studentName,
                rollNo: serverRes.pass?.rollNo || localPass?.rollNo,
                code: serverRes.pass?.code || localPass?.code,
                offline: false,
              });
              return;
            }

            if (serverRes.verdict === "ALREADY_USED") {
              setVerdict({
                status: "ALREADY_USED",
                title: "BLOCKED · ALREADY USED",
                subtitle: `Used at ${formatTime(serverRes.usedAt)} by ${
                  serverRes.usedByGate || "another gate"
                }.`,
                studentName: serverRes.pass?.studentName || localPass?.studentName,
                rollNo: serverRes.pass?.rollNo || localPass?.rollNo,
                code: serverRes.pass?.code || localPass?.code,
              });
              return;
            }

            if (serverRes.verdict === "WRONG_WORKSHOP") {
              setVerdict({
                status: "WRONG_WORKSHOP",
                title: "WRONG WORKSHOP",
                subtitle: serverRes.message,
                studentName: serverRes.pass?.studentName,
                rollNo: serverRes.pass?.rollNo,
                code: serverRes.pass?.code,
              });
              return;
            }

            setVerdict({
              status: "INVALID",
              title: "INVALID PASS",
              subtitle: serverRes.message || "Pass rejected by server.",
            });
            return;
          } catch (networkErr) {
            // Only fall back to offline mode on network/timeout/5xx errors
            const status = networkErr?.response?.status;
            if (status && status >= 400 && status < 500) {
              setVerdict({
                status: "INVALID",
                title: "INVALID PASS",
                subtitle:
                  networkErr.response?.data?.message || "Server rejected request.",
              });
              return;
            }
            // Fall through to Step 3 (offline fallback)!
          }
        }

        // STEP 3: OFFLINE MODE (OR SERVER UNREACHABLE / TIMED OUT)
        if (!localPass) {
          // If it's a cryptographically valid QR pass issued after last roster refresh,
          // we still know passId + workshopId from the signed payload!
          if (verifiedPayload) {
            const syntheticPass = {
              id: verifiedPayload.passId,
              code: "QR-ONLY",
              studentId: verifiedPayload.studentId,
              studentName: "Verified QR Pass (Newly Issued)",
              rollNo: verifiedPayload.studentId.slice(0, 10),
              workshopId: verifiedPayload.workshopId,
              usedAt: scannedAt,
              usedByGate: cleanGateId,
              pendingSync: true,
            };
            await upsertPassInLocalCache(syntheticPass);
            localPass = syntheticPass;
          } else {
            setVerdict({
              status: "INVALID",
              title: "PASS NOT IN CACHED ROSTER",
              subtitle:
                "Pass not found in local IndexedDB roster. Refresh roster when online.",
              offline: true,
            });
            return;
          }
        } else {
          await markPassUsedLocally(localPass.id, {
            usedAt: scannedAt,
            usedByGate: cleanGateId,
            pendingSync: true,
          });
        }

        const event = {
          clientEventId: uuidv4(),
          passId: localPass.id,
          code: localPass.code,
          studentName: localPass.studentName,
          rollNo: localPass.rollNo,
          workshopId,
          gateId: cleanGateId,
          scannedAt,
        };

        await enqueueOfflineCheckIn(event);
        await loadLocalState();

        setVerdict({
          status: "ALLOWED",
          title: "ENTRY ALLOWED",
          subtitle: "Saved locally in IndexedDB — will sync automatically when online.",
          studentName: localPass.studentName,
          rollNo: localPass.rollNo,
          code: localPass.code,
          offline: true,
        });
      } finally {
        setProcessing(false);
      }
    },
    [processing, gateId, workshopId, meta.publicKey, meta.workshops, isOnline, loadLocalState]
  );

  const handleManualSubmit = async (e) => {
    e.preventDefault();
    const trimmed = manualInput.trim();
    if (!trimmed) return;

    // Support both short code (XXXX-XXXX) and pasted full QR token (contains ".")
    if (trimmed.includes(".")) {
      await processCheckIn({ token: trimmed });
    } else {
      await processCheckIn({ rawCode: trimmed });
    }
    setManualInput("");
  };

  const handleQrScan = useCallback(
    (decodedText) => {
      const trimmed = decodedText.trim();
      if (trimmed.includes(".")) {
        processCheckIn({ token: trimmed });
      } else {
        processCheckIn({ rawCode: trimmed });
      }
    },
    [processCheckIn]
  );

  const activeWorkshop = meta.workshops?.find((w) => w.id === workshopId);

  return (
    <div className="page-grid">
      {/* Gate Configuration & Roster Bar */}
      <section className="panel config-bar">
        <div className="config-fields">
          <div className="field">
            <label htmlFor="gate-workshop">Active Workshop (This Door)</label>
            <select
              id="gate-workshop"
              value={workshopId}
              onChange={(e) => handleWorkshopChange(e.target.value)}
            >
              {meta.workshops?.length === 0 && (
                <option value="">Connect once to load workshops...</option>
              )}
              {meta.workshops?.map((w) => (
                <option key={w.id} value={w.id}>
                  {w.name} — {w.room}
                </option>
              ))}
            </select>
          </div>

          <div className="field field-sm">
            <label htmlFor="gate-id">Gate ID</label>
            <input
              id="gate-id"
              type="text"
              value={gateId}
              onChange={(e) => handleGateIdChange(e.target.value)}
              placeholder="Gate-A"
            />
          </div>
        </div>

        <div className="roster-meta">
          <div className="meta-chip">
            <span>Cached Roster</span>
            <strong>{meta.passCount} passes</strong>
          </div>
          <div className="meta-chip">
            <span>Public Key</span>
            <strong>{meta.publicKey ? "Loaded (Ed25519)" : "Missing"}</strong>
          </div>
          <div className="meta-chip">
            <span>Last Refresh</span>
            <strong>{formatTime(meta.lastRosterRefreshAt)}</strong>
          </div>
          <div className="meta-actions">
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => refreshRoster({ silent: false })}
              disabled={!isOnline || refreshingRoster}
            >
              {refreshingRoster ? "Refreshing..." : "Refresh Roster"}
            </button>
            <button
              type="button"
              className="btn btn-primary"
              onClick={runSync}
              disabled={!isOnline || syncing || pendingQueue.length === 0}
            >
              {syncing
                ? "Syncing..."
                : `Sync Queue (${pendingQueue.length})`}
            </button>
          </div>
        </div>
        {rosterError && <div className="inline-error">{rosterError}</div>}
      </section>

      {/* Main Two-Column Gate Desk */}
      <div className="gate-columns">
        {/* Left: Scanner + Manual Entry */}
        <section className="panel">
          <QrScanner onScan={handleQrScan} disabled={processing} />

          <div className="divider">
            <span>OR MANUAL FALLBACK</span>
          </div>

          <form className="manual-form" onSubmit={handleManualSubmit}>
            <label htmlFor="manual-code">
              Short Code (<code>XXXX-XXXX</code>) or Paste Signed QR Token
            </label>
            <div className="manual-row">
              <input
                id="manual-code"
                type="text"
                value={manualInput}
                onChange={(e) => setManualInput(e.target.value)}
                placeholder="e.g. 7K3M-9P2Q or paste QR token..."
                autoComplete="off"
              />
              <button
                type="submit"
                className="btn btn-primary"
                disabled={processing || !manualInput.trim()}
              >
                {processing ? "Checking..." : "Check In"}
              </button>
            </div>
            <p className="muted-sm">
              Works 100% offline. Ed25519 signature verification runs locally in the
              browser with zero network calls.
            </p>
          </form>
        </section>

        {/* Right: Verdict Banner + Offline Queue & Sync Results */}
        <section className="panel verdict-panel">
          {verdict ? (
            <div className={`verdict-card verdict-${verdict.status.toLowerCase()}`}>
              <div className="verdict-top">
                <span className="verdict-badge">{verdict.status.replace("_", " ")}</span>
                {verdict.offline && (
                  <span className="pill pill-offline">OFFLINE · PENDING SYNC</span>
                )}
                {verdict.offline === false && (
                  <span className="pill pill-online">VERIFIED ONLINE</span>
                )}
              </div>

              <h2 className="verdict-title">{verdict.title}</h2>
              <p className="verdict-subtitle">{verdict.subtitle}</p>

              {(verdict.studentName || verdict.code) && (
                <div className="verdict-student">
                  {verdict.studentName && (
                    <div>
                      <span className="detail-label">Student</span>
                      <strong>{verdict.studentName}</strong>
                    </div>
                  )}
                  {verdict.rollNo && (
                    <div>
                      <span className="detail-label">Roll No</span>
                      <strong>{verdict.rollNo}</strong>
                    </div>
                  )}
                  {verdict.code && (
                    <div>
                      <span className="detail-label">Pass Code</span>
                      <strong>{formatShortCode(verdict.code)}</strong>
                    </div>
                  )}
                </div>
              )}
            </div>
          ) : (
            <div className="verdict-empty">
              <div className="verdict-empty-icon">QR</div>
              <h3>Ready at {gateId || "Gate-A"}</h3>
              <p className="muted-sm">
                {activeWorkshop
                  ? `Checking in for ${activeWorkshop.name} (${activeWorkshop.room})`
                  : "Select a workshop above to start scanning."}
              </p>
            </div>
          )}

          {/* Pending Offline Queue */}
          <div className="queue-section">
            <div className="section-head">
              <h4>Pending Offline Queue ({pendingQueue.length})</h4>
              {pendingQueue.length > 0 && !isOnline && (
                <span className="muted-sm">Saved in IndexedDB · auto-syncs when online</span>
              )}
            </div>

            {pendingQueue.length === 0 ? (
              <p className="muted-sm">No pending offline check-ins.</p>
            ) : (
              <ul className="queue-list">
                {pendingQueue.map((ev) => (
                  <li key={ev.clientEventId} className="queue-item">
                    <div>
                      <strong>{ev.studentName || ev.passId}</strong>
                      <span className="muted-sm">
                        {" "}
                        · {ev.rollNo || ""} · {formatShortCode(ev.code || "")}
                      </span>
                    </div>
                    <span className="pill pill-offline">
                      {formatTime(ev.scannedAt)}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>

          {/* Recent Sync Results */}
          {syncHistory.length > 0 && (
            <div className="queue-section">
              <div className="section-head">
                <h4>Recent Sync Results</h4>
                <button
                  type="button"
                  className="btn-link"
                  onClick={async () => {
                    await clearSyncHistory();
                    setSyncHistory([]);
                  }}
                >
                  Clear
                </button>
              </div>
              <ul className="queue-list">
                {syncHistory.slice(0, 8).map((item) => (
                  <li key={item.clientEventId} className="queue-item">
                    <div>
                      <strong>{item.studentName || item.passId}</strong>
                      <div className="muted-sm">{item.message}</div>
                    </div>
                    <span
                      className={`pill ${
                        item.verdict === "ACCEPTED"
                          ? "pill-valid"
                          : "pill-conflict"
                      }`}
                    >
                      {item.verdict}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
