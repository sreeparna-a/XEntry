import { useEffect, useState } from "react";
import { checkBackendHealth } from "./api";

function App() {
  const [status, setStatus] = useState("checking");
  const [message, setMessage] = useState("Checking backend connection...");
  const [timestamp, setTimestamp] = useState(null);

  const testConnection = async () => {
    setStatus("checking");
    setMessage("Checking backend connection...");
    setTimestamp(null);

    try {
      const data = await checkBackendHealth();
      setStatus("connected");
      setMessage(data.message || "Connected to backend!");
      setTimestamp(data.timestamp || null);
    } catch (err) {
      setStatus("error");
      setMessage(
        err.response?.data?.message ||
          "Could not connect to backend. Make sure the server is running on http://localhost:8080."
      );
    }
  };

  useEffect(() => {
    testConnection();
  }, []);

  return (
    <main className="container">
      <div className="card">
        <h1>XEntry</h1>
        <p className="subtitle">Backend Connection Status</p>

        <div className={`status-box ${status}`}>
          <span className={`dot ${status}`} />
          <div className="status-text">
            <strong>
              {status === "checking" && "Connecting..."}
              {status === "connected" && "Backend Connected"}
              {status === "error" && "Connection Failed"}
            </strong>
            <p>{message}</p>
            {timestamp && (
              <small>Server time: {new Date(timestamp).toLocaleString()}</small>
            )}
          </div>
        </div>

        <button onClick={testConnection} disabled={status === "checking"}>
          {status === "checking" ? "Checking..." : "Check Again"}
        </button>
      </div>
    </main>
  );
}

export default App;
