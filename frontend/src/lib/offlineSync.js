import { fetchRoster, syncOfflineEvents } from "../api";
import {
  getPendingQueue,
  getRosterMeta,
  loadGateConfig,
  mergeRosterIntoDB,
  recordSyncResults,
  removePendingEvents,
  touchRosterRefreshTime,
} from "./db";

export const AUTO_REFRESH_INTERVAL_MS = 60_000; // 1 minute
const MIN_CROSS_TAB_INTERVAL_MS = 55_000;
const LOCK_TTL_MS = 15_000;
const MAX_JITTER_MS = 4_000;
const MAX_BACKOFF_MS = 5 * 60_000;

const STORAGE_LAST_SYNC_KEY = "xentry_roster_last_sync_ms";
const STORAGE_LOCK_KEY = "xentry_roster_sync_lock";
const STORAGE_BROADCAST_KEY = "xentry_offline_sync_event";
const CHANNEL_NAME = "xentry_offline_sync";

const TAB_ID = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

const listeners = new Set();
let broadcastChannel = null;
let rosterRefreshPromise = null;
let queueSyncPromise = null;

function emitLocal(event) {
  for (const listener of listeners) {
    try {
      listener(event);
    } catch {
      // ignore subscriber errors
    }
  }
}

function initCrossTabChannel() {
  if (typeof window === "undefined") return;

  if (!broadcastChannel && "BroadcastChannel" in window) {
    try {
      broadcastChannel = new BroadcastChannel(CHANNEL_NAME);
      broadcastChannel.onmessage = (msg) => {
        if (msg?.data && msg.data.sender !== TAB_ID) {
          emitLocal(msg.data);
        }
      };
    } catch {
      broadcastChannel = null;
    }
  }

  window.addEventListener("storage", (e) => {
    if (e.key !== STORAGE_BROADCAST_KEY || !e.newValue) return;
    try {
      const parsed = JSON.parse(e.newValue);
      if (parsed && parsed.sender !== TAB_ID) {
        emitLocal(parsed);
      }
    } catch {
      // ignore malformed storage event
    }
  });
}

initCrossTabChannel();

export function subscribeOfflineSync(listener) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function notifyLocalCacheChanged(type = "CACHE_UPDATED") {
  const payload = { type, sender: TAB_ID, at: Date.now() };
  emitLocal(payload);

  if (broadcastChannel) {
    try {
      broadcastChannel.postMessage(payload);
      return;
    } catch {
      // fall back to localStorage event
    }
  }

  try {
    localStorage.setItem(STORAGE_BROADCAST_KEY, JSON.stringify(payload));
  } catch {
    // ignore storage quota / private mode errors
  }
}

export function getLastRosterSyncMs() {
  try {
    const raw = localStorage.getItem(STORAGE_LAST_SYNC_KEY);
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? parsed : 0;
  } catch {
    return 0;
  }
}

function setLastRosterSyncMs(ts) {
  try {
    localStorage.setItem(STORAGE_LAST_SYNC_KEY, String(ts));
  } catch {
    // ignore
  }
}

function tryAcquireCrossTabLock() {
  try {
    const now = Date.now();
    const raw = localStorage.getItem(STORAGE_LOCK_KEY);
    if (raw) {
      const lock = JSON.parse(raw);
      if (lock && lock.owner !== TAB_ID && now - lock.at < LOCK_TTL_MS) {
        return false;
      }
    }
    localStorage.setItem(
      STORAGE_LOCK_KEY,
      JSON.stringify({ owner: TAB_ID, at: now })
    );
    return true;
  } catch {
    return true;
  }
}

function releaseCrossTabLock() {
  try {
    const raw = localStorage.getItem(STORAGE_LOCK_KEY);
    if (!raw) return;
    const lock = JSON.parse(raw);
    if (lock?.owner === TAB_ID) {
      localStorage.removeItem(STORAGE_LOCK_KEY);
    }
  } catch {
    // ignore
  }
}

/**
 * Refreshes the IndexedDB offline roster from GET /api/roster.
 * - Uses ETag / If-None-Match so unchanged rosters return 304 Not Modified (0 bytes, no full IDB rewrite).
 * - Coordinates across open browser tabs so only one tab polls per minute.
 * - Pass { force: true } for explicit manual refreshes.
 */
export async function refreshOfflineRoster({
  force = false,
  skipCrossTabCheck = false,
} = {}) {
  if (rosterRefreshPromise) {
    return rosterRefreshPromise;
  }

  rosterRefreshPromise = (async () => {
    const meta = await getRosterMeta();
    const hasWarmCache = Boolean(meta.publicKey);

    if (!force && !skipCrossTabCheck && hasWarmCache) {
      const age = Date.now() - getLastRosterSyncMs();
      if (age < MIN_CROSS_TAB_INTERVAL_MS) {
        return { skipped: true, reason: "fresh" };
      }
      if (!tryAcquireCrossTabLock()) {
        return { skipped: true, reason: "locked" };
      }
    }

    try {
      const result = await fetchRoster({
        etag: hasWarmCache ? meta.rosterEtag : null,
        force,
      });

      if (result.notModified) {
        await touchRosterRefreshTime(result.etag);
      } else if (result.roster) {
        await mergeRosterIntoDB(result.roster, { etag: result.etag });
      }

      setLastRosterSyncMs(Date.now());
      notifyLocalCacheChanged("ROSTER_UPDATED");

      return {
        skipped: false,
        notModified: result.notModified,
      };
    } finally {
      releaseCrossTabLock();
    }
  })().finally(() => {
    rosterRefreshPromise = null;
  });

  return rosterRefreshPromise;
}

/**
 * Syncs any queued offline check-ins to POST /api/sync, then refreshes the roster cache.
 */
export async function syncOfflinePendingQueue({ gateId = null } = {}) {
  if (queueSyncPromise) {
    return queueSyncPromise;
  }

  queueSyncPromise = (async () => {
    const queue = await getPendingQueue();
    if (queue.length === 0) {
      return { syncedCount: 0, pendingCount: 0 };
    }

    const activeGateId = (gateId || loadGateConfig().gateId || "Gate-A").trim();
    const response = await syncOfflineEvents({
      gateId: activeGateId,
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

    // Refresh roster right after syncing so local cache reflects server state
    try {
      await refreshOfflineRoster({ force: false, skipCrossTabCheck: true });
    } catch {
      // non-fatal: local cache was already updated by recordSyncResults
    }

    const remaining = await getPendingQueue();
    notifyLocalCacheChanged("QUEUE_SYNCED");

    return {
      syncedCount: syncedIds.length,
      pendingCount: remaining.length,
    };
  })().finally(() => {
    queueSyncPromise = null;
  });

  return queueSyncPromise;
}

/**
 * Computes next poll delay with exponential backoff + small random jitter
 * to avoid thundering herds across gate devices.
 */
export function computeNextRefreshDelay(consecutiveErrors = 0) {
  const backoffMultiplier = Math.min(2 ** consecutiveErrors, 5);
  const base = Math.min(
    AUTO_REFRESH_INTERVAL_MS * backoffMultiplier,
    MAX_BACKOFF_MS
  );
  const jitter = Math.floor(Math.random() * MAX_JITTER_MS);
  return base + jitter;
}
