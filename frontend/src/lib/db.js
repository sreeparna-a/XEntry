import { openDB } from "idb";

const DB_NAME = "xentry_offline_db";
const DB_VERSION = 1;

let dbPromise = null;

export function getDB() {
  if (!dbPromise) {
    dbPromise = openDB(DB_NAME, DB_VERSION, {
      upgrade(db) {
        if (!db.objectStoreNames.contains("meta")) {
          db.createObjectStore("meta");
        }
        if (!db.objectStoreNames.contains("passes")) {
          const passStore = db.createObjectStore("passes", { keyPath: "id" });
          passStore.createIndex("by_code", "code", { unique: false });
          passStore.createIndex("by_workshop", "workshopId", { unique: false });
        }
        if (!db.objectStoreNames.contains("pendingQueue")) {
          const queueStore = db.createObjectStore("pendingQueue", {
            keyPath: "clientEventId",
          });
          queueStore.createIndex("by_scannedAt", "scannedAt");
        }
        if (!db.objectStoreNames.contains("syncHistory")) {
          db.createObjectStore("syncHistory", { keyPath: "clientEventId" });
        }
      },
    });
  }
  return dbPromise;
}

/**
 * Saves roster from GET /api/roster into IndexedDB.
 * Preserves local used state only while an offline check-in is still pendingSync;
 * otherwise trusts the server snapshot and prunes passes deleted on the server.
 */
export async function mergeRosterIntoDB(roster, { etag = null } = {}) {
  const db = await getDB();
  const tx = db.transaction(["meta", "passes"], "readwrite");
  const metaStore = tx.objectStore("meta");
  const passStore = tx.objectStore("passes");

  await metaStore.put(roster.publicKey, "publicKey");
  await metaStore.put(roster.generatedAt, "generatedAt");
  await metaStore.put(roster.workshops || [], "workshops");
  await metaStore.put(new Date().toISOString(), "lastRosterRefreshAt");
  if (etag) {
    await metaStore.put(etag, "rosterEtag");
  }

  const serverPasses = roster.passes || [];
  const serverIds = new Set(serverPasses.map((p) => p.id));

  // Remove stale passes that no longer exist on the server
  const existingKeys = await passStore.getAllKeys();
  for (const key of existingKeys) {
    if (!serverIds.has(key)) {
      await passStore.delete(key);
    }
  }

  for (const serverPass of serverPasses) {
    const localPass = await passStore.get(serverPass.id);
    const keepLocalPending = Boolean(!serverPass.usedAt && localPass?.pendingSync);
    const mergedUsedAt =
      serverPass.usedAt || (keepLocalPending ? localPass.usedAt : null);
    const mergedUsedByGate = serverPass.usedAt
      ? serverPass.usedByGate
      : keepLocalPending
      ? localPass.usedByGate || null
      : null;

    await passStore.put({
      ...serverPass,
      usedAt: mergedUsedAt,
      usedByGate: mergedUsedByGate,
      pendingSync: keepLocalPending,
    });
  }

  await tx.done;
}

export async function touchRosterRefreshTime(etag = null) {
  const db = await getDB();
  const tx = db.transaction("meta", "readwrite");
  const nowIso = new Date().toISOString();
  await tx.store.put(nowIso, "lastRosterRefreshAt");
  if (etag) {
    await tx.store.put(etag, "rosterEtag");
  }
  await tx.done;
  return nowIso;
}

export async function getRosterMeta() {
  const db = await getDB();
  const [
    publicKey,
    generatedAt,
    workshops,
    lastRosterRefreshAt,
    rosterEtag,
    passCount,
  ] = await Promise.all([
    db.get("meta", "publicKey"),
    db.get("meta", "generatedAt"),
    db.get("meta", "workshops"),
    db.get("meta", "lastRosterRefreshAt"),
    db.get("meta", "rosterEtag"),
    db.count("passes"),
  ]);

  return {
    publicKey: publicKey || null,
    generatedAt: generatedAt || null,
    workshops: workshops || [],
    lastRosterRefreshAt: lastRosterRefreshAt || null,
    rosterEtag: rosterEtag || null,
    passCount: passCount || 0,
  };
}

export async function getPassById(passId) {
  const db = await getDB();
  return db.get("passes", passId);
}

export async function getPassByCode(cleanCode) {
  const db = await getDB();
  return db.getFromIndex("passes", "by_code", cleanCode);
}

export async function markPassUsedLocally(passId, { usedAt, usedByGate, pendingSync = false }) {
  const db = await getDB();
  const existing = await db.get("passes", passId);
  if (!existing) return null;

  const updated = {
    ...existing,
    usedAt: existing.usedAt || usedAt,
    usedByGate: existing.usedByGate || usedByGate,
    pendingSync: existing.usedAt ? existing.pendingSync : pendingSync,
  };
  await db.put("passes", updated);
  return updated;
}

export async function upsertPassInLocalCache(passData) {
  const db = await getDB();
  const existing = await db.get("passes", passData.id);
  const mergedUsedAt = passData.usedAt || existing?.usedAt || null;
  const mergedUsedByGate = passData.usedAt
    ? passData.usedByGate
    : existing?.usedByGate || passData.usedByGate || null;

  const record = {
    id: passData.id,
    code: passData.code,
    studentId: passData.studentId,
    studentName: passData.studentName,
    rollNo: passData.rollNo,
    department: passData.department || null,
    workshopId: passData.workshopId,
    usedAt: mergedUsedAt,
    usedByGate: mergedUsedByGate,
    pendingSync: Boolean(!passData.usedAt && existing?.pendingSync),
  };
  await db.put("passes", record);
  return record;
}

export async function enqueueOfflineCheckIn(event) {
  const db = await getDB();
  await db.put("pendingQueue", event);
}

export async function getPendingQueue() {
  const db = await getDB();
  const all = await db.getAll("pendingQueue");
  return all.sort(
    (a, b) => new Date(a.scannedAt).getTime() - new Date(b.scannedAt).getTime()
  );
}

export async function removePendingEvents(clientEventIds) {
  const db = await getDB();
  const tx = db.transaction("pendingQueue", "readwrite");
  for (const id of clientEventIds) {
    await tx.store.delete(id);
  }
  await tx.done;
}

export async function recordSyncResults(results, syncedAt) {
  const db = await getDB();
  const tx = db.transaction(["syncHistory", "passes"], "readwrite");
  const historyStore = tx.objectStore("syncHistory");
  const passStore = tx.objectStore("passes");

  for (const r of results) {
    await historyStore.put({
      ...r,
      syncedAt,
    });

    if (r.passId) {
      const p = await passStore.get(r.passId);
      if (p) {
        await passStore.put({
          ...p,
          usedAt: r.usedAt || p.usedAt,
          usedByGate: r.usedByGate || p.usedByGate,
          pendingSync: false,
        });
      }
    }
  }
  await tx.done;
}

export async function getSyncHistory(limit = 30) {
  const db = await getDB();
  const all = await db.getAll("syncHistory");
  return all
    .sort((a, b) => new Date(b.syncedAt).getTime() - new Date(a.syncedAt).getTime())
    .slice(0, limit);
}

export async function clearSyncHistory() {
  const db = await getDB();
  await db.clear("syncHistory");
}

export function loadGateConfig() {
  try {
    const raw = localStorage.getItem("xentry_gate_config");
    if (raw) {
      const parsed = JSON.parse(raw);
      return {
        workshopId: parsed.workshopId || "",
        gateId: parsed.gateId || "Gate-A",
      };
    }
  } catch {
    // ignore
  }
  return { workshopId: "", gateId: "Gate-A" };
}

export function saveGateConfig(config) {
  try {
    localStorage.setItem("xentry_gate_config", JSON.stringify(config));
  } catch {
    // ignore
  }
}
