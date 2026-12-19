import { useCallback, useEffect, useRef, useState } from "react";
import { v4 as uuidv4 } from "uuid";
import QrScanner from "../components/QrScanner";
import { submitCheckIn } from "../api";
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
  saveGateConfig,
  upsertPassInLocalCache,
} from "../lib/db";
import {
  notifyLocalCacheChanged,
  refreshOfflineRoster,
  subscribeOfflineSync,
  syncOfflinePendingQueue,
} from "../lib/offlineSync";

function formatTime(iso) {
  if (!iso) return "—";
  return new Date(iso).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function playFeedbackTone(success) {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.connect(gain);
    gain.connect(ctx.destination);

    if (success) {
      osc.type = "sine";
      osc.frequency.setValueAtTime(880, ctx.currentTime);
      osc.frequency.setValueAtTime(1174.66, ctx.currentTime + 0.09);
      gain.gain.setValueAtTime(0.14, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.24);
      osc.start();
      osc.stop(ctx.currentTime + 0.25);
    } else {
      osc.type = "sawtooth";
      osc.frequency.setValueAtTime(240, ctx.currentTime);
      osc.frequency.setValueAtTime(180, ctx.currentTime + 0.14);
      gain.gain.setValueAtTime(0.14, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.34);
      osc.start();
      osc.stop(ctx.currentTime + 0.35);
    }
  } catch {
    // ignore audio errors if blocked
  }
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
  const [showModal, setShowModal] = useState(false);
  const [processing, setProcessing] = useState(false);

  const presentVerdict = useCallback((nextVerdict) => {
    setVerdict(nextVerdict);
    setShowModal(true);
    playFeedbackTone(nextVerdict?.status === "ALLOWED");
  }, []);

  useEffect(() => {
    if (!showModal) return;
    const onKeyDown = (e) => {
      if (e.key === "Escape" || e.key === "Enter") {
        setShowModal(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [showModal]);
  const [refreshingRoster, setRefreshingRoster] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [rosterError, setRosterError] = useState("");

  const gateIdRef = useRef(gateId);
  gateIdRef.current = gateId;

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

    if (m.workshops?.length > 0) {
      setWorkshopId((prev) => {
        if (prev) return prev;
        const firstId = m.workshops[0].id;
        saveGateConfig({ gateId: gateIdRef.current, workshopId: firstId });
        return firstId;
      });
    }
  }, [onPendingCountChange]);

  const refreshRoster = useCallback(
    async ({ silent = false, force = false } = {}) => {
      if (!isOnline) return;
      if (!silent) setRefreshingRoster(true);
      setRosterError("");
      try {
        await refreshOfflineRoster({ force });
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
    if (!isOnline) return;
    setSyncing(true);
    try {
      await syncOfflinePendingQueue({ gateId: gateIdRef.current });
      await loadLocalState();
    } catch {
      // keep events in IndexedDB queue and retry on next sync
    } finally {
      setSyncing(false);
    }
  }, [isOnline, loadLocalState]);

  // Initial load from IndexedDB + subscribe to app-wide 1-minute auto-refresh & cross-tab updates
  useEffect(() => {
    loadLocalState();
    return subscribeOfflineSync(() => {
      loadLocalState();
    });
  }, [loadLocalState]);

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
        presentVerdict({
          status: "INVALID",
          scanType: "INVALID PASS",
          title: "SELECT A WORKSHOP",
          subtitle: "Choose which workshop this gate is checking in for.",
          scannedAt: new Date().toISOString(),
          gateId: cleanGateId,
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
            presentVerdict({
              status: "INVALID",
              scanType: "INVALID / FORGED QR",
              title: "INVALID / FORGED PASS",
              subtitle: check.error,
              mode: "LOCAL_CRYPTO",
              scannedAt,
              gateId: cleanGateId,
            });
            return;
          }
          verifiedPayload = check.payload;
          localPass = await getPassById(verifiedPayload.passId);

          // Check workshop directly from signed payload even before roster lookup
          if (verifiedPayload.workshopId !== workshopId) {
            presentVerdict({
              status: "WRONG_WORKSHOP",
              scanType: "WRONG WORKSHOP",
              title: "WRONG WORKSHOP",
              subtitle: `This pass is for ${findWorkshopName(verifiedPayload.workshopId)}.`,
              studentName: localPass?.studentName,
              rollNo: localPass?.rollNo,
              department: localPass?.department,
              code: localPass?.code,
              workshopName: findWorkshopName(verifiedPayload.workshopId),
              scannedAt,
              gateId: cleanGateId,
            });
            return;
          }
        } else if (rawCode) {
          cleanCode = normalizeShortCode(rawCode);
          if (cleanCode.length !== 8) {
            presentVerdict({
              status: "INVALID",
              scanType: "INVALID CODE",
              title: "INVALID CODE FORMAT",
              subtitle: "Short code must be 8 characters (e.g. ABCD-2345).",
              scannedAt,
              gateId: cleanGateId,
            });
            return;
          }
          localPass = await getPassByCode(cleanCode);
        }

        // If found locally, check workshop & local used flag first
        if (localPass) {
          if (localPass.workshopId !== workshopId) {
            presentVerdict({
              status: "WRONG_WORKSHOP",
              scanType: "WRONG WORKSHOP",
              title: "WRONG WORKSHOP",
              subtitle: `This pass is for ${findWorkshopName(localPass.workshopId)}.`,
              studentName: localPass.studentName,
              rollNo: localPass.rollNo,
              department: localPass.department,
              code: localPass.code,
              workshopName: findWorkshopName(localPass.workshopId),
              scannedAt,
              gateId: cleanGateId,
            });
            return;
          }

          if (localPass.usedAt) {
            presentVerdict({
              status: "ALREADY_USED",
              scanType: "DUPLICATE SCAN · BLOCKED",
              title: "DUPLICATE SCAN — ALREADY USED",
              subtitle: `First scanned at ${formatTime(localPass.usedAt)} by ${
                localPass.usedByGate || "unknown gate"
              }.`,
              studentName: localPass.studentName,
              rollNo: localPass.rollNo,
              department: localPass.department,
              code: localPass.code,
              workshopName: findWorkshopName(localPass.workshopId),
              usedAt: localPass.usedAt,
              usedByGate: localPass.usedByGate,
              pendingSync: localPass.pendingSync,
              scannedAt,
              gateId: cleanGateId,
            });

            // Record the blocked duplicate attempt on the server (or queue offline for sync)
            const duplicateEvent = {
              clientEventId: uuidv4(),
              passId: localPass.id,
              code: localPass.code,
              studentName: localPass.studentName,
              rollNo: localPass.rollNo,
              workshopId,
              gateId: cleanGateId,
              scannedAt,
            };

            if (isOnline && !localPass.pendingSync) {
              try {
                await submitCheckIn({
                  ...(token ? { token } : {}),
                  ...(cleanCode ? { code: cleanCode } : {}),
                  passId: localPass.id,
                  gateId: cleanGateId,
                  workshopId,
                  scannedAt,
                  clientEventId: duplicateEvent.clientEventId,
                });
              } catch {
                await enqueueOfflineCheckIn(duplicateEvent);
                notifyLocalCacheChanged("DUPLICATE_OFFLINE");
                await loadLocalState();
              }
            } else {
              await enqueueOfflineCheckIn(duplicateEvent);
              notifyLocalCacheChanged("DUPLICATE_OFFLINE");
              await loadLocalState();
            }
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
              notifyLocalCacheChanged("CHECKIN_ONLINE");
              await loadLocalState();
            }

            if (serverRes.verdict === "ACCEPTED") {
              presentVerdict({
                status: "ALLOWED",
                scanType: "FIRST-TIME SCAN · VALID",
                title: "VALID ENTRY — FIRST-TIME SCAN",
                subtitle: "Verified & marked used on server.",
                studentName: serverRes.pass?.studentName || localPass?.studentName,
                rollNo: serverRes.pass?.rollNo || localPass?.rollNo,
                department: serverRes.pass?.department || localPass?.department,
                code: serverRes.pass?.code || localPass?.code,
                workshopName:
                  serverRes.pass?.workshopName || findWorkshopName(workshopId),
                offline: false,
                scannedAt,
                gateId: cleanGateId,
              });
              return;
            }

            if (serverRes.verdict === "ALREADY_USED") {
              presentVerdict({
                status: "ALREADY_USED",
                scanType: "DUPLICATE SCAN · BLOCKED",
                title: "DUPLICATE SCAN — ALREADY USED",
                subtitle: `First scanned at ${formatTime(serverRes.usedAt)} by ${
                  serverRes.usedByGate || "another gate"
                }.`,
                studentName: serverRes.pass?.studentName || localPass?.studentName,
                rollNo: serverRes.pass?.rollNo || localPass?.rollNo,
                department: serverRes.pass?.department || localPass?.department,
                code: serverRes.pass?.code || localPass?.code,
                workshopName:
                  serverRes.pass?.workshopName || findWorkshopName(workshopId),
                usedAt: serverRes.usedAt,
                usedByGate: serverRes.usedByGate,
                scannedAt,
                gateId: cleanGateId,
              });
              return;
            }

            if (serverRes.verdict === "WRONG_WORKSHOP") {
              presentVerdict({
                status: "WRONG_WORKSHOP",
                scanType: "WRONG WORKSHOP",
                title: "WRONG WORKSHOP",
                subtitle: serverRes.message,
                studentName: serverRes.pass?.studentName,
                rollNo: serverRes.pass?.rollNo,
                department: serverRes.pass?.department,
                code: serverRes.pass?.code,
                workshopName: serverRes.pass?.workshopName,
                scannedAt,
                gateId: cleanGateId,
              });
              return;
            }

            presentVerdict({
              status: "INVALID",
              scanType: "INVALID PASS",
              title: "INVALID PASS",
              subtitle: serverRes.message || "Pass rejected by server.",
              scannedAt,
              gateId: cleanGateId,
            });
            return;
          } catch (networkErr) {
            // Only fall back to offline mode on network/timeout/5xx errors
            const status = networkErr?.response?.status;
            if (status && status >= 400 && status < 500) {
              presentVerdict({
                status: "INVALID",
                scanType: "INVALID PASS",
                title: "INVALID PASS",
                subtitle:
                  networkErr.response?.data?.message || "Server rejected request.",
                scannedAt,
                gateId: cleanGateId,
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
            presentVerdict({
              status: "INVALID",
              scanType: "NOT FOUND IN ROSTER",
              title: "PASS NOT IN CACHED ROSTER",
              subtitle:
                "Pass not found in local IndexedDB roster. Refresh roster when online.",
              offline: true,
              scannedAt,
              gateId: cleanGateId,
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
        notifyLocalCacheChanged("CHECKIN_OFFLINE");
        await loadLocalState();

        presentVerdict({
          status: "ALLOWED",
          scanType: "FIRST-TIME SCAN · VALID (OFFLINE)",
          title: "VALID ENTRY — FIRST-TIME SCAN",
          subtitle: "Saved locally in IndexedDB — will sync automatically when online.",
          studentName: localPass.studentName,
          rollNo: localPass.rollNo,
          department: localPass.department,
          code: localPass.code,
          workshopName: findWorkshopName(workshopId),
          offline: true,
          scannedAt,
          gateId: cleanGateId,
        });
      } finally {
        setProcessing(false);
      }
    },
    [
      processing,
      gateId,
      workshopId,
      meta.publicKey,
      meta.workshops,
      isOnline,
      loadLocalState,
      presentVerdict,
    ]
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
            <span>Public Key</span>
            <strong>{meta.publicKey ? "Loaded (Ed25519)" : "Missing"}</strong>
          </div>
          <div className="meta-chip">
            <span>Last Refresh (Auto · 1m)</span>
            <strong>{formatTime(meta.lastRosterRefreshAt)}</strong>
          </div>
          <div className="meta-actions">
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => refreshRoster({ silent: false, force: true })}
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
          <QrScanner
            onScan={handleQrScan}
            disabled={processing}
            paused={showModal}
          />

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

      {/* Scan Result Pop-Up Modal */}
      {showModal && verdict && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          onClick={() => setShowModal(false)}
        >
          <div
            className={`modal-card modal-${verdict.status.toLowerCase()}`}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="modal-header">
              {verdict.status === "ALLOWED" && (
                <div className="modal-icon modal-icon-allowed">✓</div>
              )}
              {verdict.status === "WRONG_WORKSHOP" && (
                <div className="modal-icon modal-icon-wrong_workshop">!</div>
              )}
              <div className="modal-badges">
                <span
                  className={`pill ${
                    verdict.status === "ALLOWED"
                      ? "pill-valid"
                      : verdict.status === "WRONG_WORKSHOP"
                      ? "pill-offline"
                      : "pill-conflict"
                  }`}
                >
                  {verdict.scanType || verdict.status.replace("_", " ")}
                </span>
                {verdict.offline && (
                  <span className="pill pill-offline">OFFLINE · PENDING SYNC</span>
                )}
              </div>
            </div>

            <h2 className="modal-title">{verdict.title}</h2>
            <p className="modal-subtitle">{verdict.subtitle}</p>

            {(verdict.studentName || verdict.rollNo || verdict.code) && (
              <div className="modal-student-box">
                <div className="modal-student-name">
                  <span className="detail-label">Student Name</span>
                  <strong>{verdict.studentName || "Unknown"}</strong>
                </div>
                <div className="modal-student-grid">
                  {verdict.rollNo && (
                    <div>
                      <span className="detail-label">Roll No</span>
                      <strong>
                        {verdict.rollNo}
                        {verdict.department ? ` · ${verdict.department}` : ""}
                      </strong>
                    </div>
                  )}
                  {verdict.code && (
                    <div>
                      <span className="detail-label">Pass Code</span>
                      <strong className="code-badge">
                        {formatShortCode(verdict.code)}
                      </strong>
                    </div>
                  )}
                  {verdict.workshopName && (
                    <div>
                      <span className="detail-label">Workshop</span>
                      <strong>{verdict.workshopName}</strong>
                    </div>
                  )}
                  <div>
                    <span className="detail-label">Scan Status</span>
                    <strong>
                      {verdict.status === "ALLOWED"
                        ? "First-Time Valid Scan"
                        : verdict.status === "ALREADY_USED"
                        ? "Duplicate Scan (Blocked)"
                        : verdict.status === "WRONG_WORKSHOP"
                        ? "Wrong Workshop"
                        : "Invalid Pass"}
                    </strong>
                  </div>
                </div>
              </div>
            )}

            <div className="modal-actions">
              <button
                type="button"
                className="btn btn-primary btn-lg"
                onClick={() => setShowModal(false)}
                autoFocus
              >
                Scan Next Student
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
