import axios from "axios";

const BASE_URL =
  import.meta.env.VITE_API_URL ||
  import.meta.env.VITE_BASE_URL ||
  "http://localhost:8080";

const api = axios.create({
  baseURL: BASE_URL.replace(/\/$/, ""),
  headers: {
    "Content-Type": "application/json",
  },
  timeout: 6000,
});

export const checkBackendHealth = async () => {
  const { data } = await api.get("/api/health", { timeout: 3500 });
  return data;
};

export const fetchWorkshops = async () => {
  const { data } = await api.get("/api/workshops");
  return data.workshops;
};

export const fetchRoster = async () => {
  const { data } = await api.get("/api/roster", { timeout: 8000 });
  return data;
};

export const issuePass = async (payload) => {
  const { data } = await api.post("/api/passes", payload);
  return data;
};

export const fetchPasses = async (params = {}) => {
  const { data } = await api.get("/api/passes", { params });
  return data.passes;
};

export const submitCheckIn = async (payload) => {
  // Shorter timeout so dropped hall Wi-Fi falls back cleanly to offline mode
  const { data } = await api.post("/api/checkin", payload, { timeout: 3500 });
  return data;
};

export const syncOfflineEvents = async ({ gateId, events }) => {
  const { data } = await api.post(
    "/api/sync",
    { gateId, events },
    { timeout: 10000 }
  );
  return data;
};

export const fetchLogs = async (limit = 50) => {
  const { data } = await api.get("/api/logs", { params: { limit } });
  return data.logs;
};

export default api;
