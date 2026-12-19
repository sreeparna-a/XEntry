import { useEffect, useRef, useState } from "react";
import { Html5Qrcode } from "html5-qrcode";

const SCANNER_ELEMENT_ID = "xentry-qr-reader";

export default function QrScanner({ onScan, disabled = false }) {
  const [active, setActive] = useState(false);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState("");
  const scannerRef = useRef(null);
  const lastScanRef = useRef({ text: "", at: 0 });
  const onScanRef = useRef(onScan);

  useEffect(() => {
    onScanRef.current = onScan;
  }, [onScan]);

  const stopScanner = async () => {
    const instance = scannerRef.current;
    scannerRef.current = null;
    if (instance) {
      try {
        if (instance.isScanning) {
          await instance.stop();
        }
        await instance.clear();
      } catch {
        // ignore cleanup errors
      }
    }
    setActive(false);
    setStarting(false);
  };

  const startScanner = async () => {
    if (starting || active || disabled) return;
    setError("");
    setStarting(true);

    try {
      const instance = new Html5Qrcode(SCANNER_ELEMENT_ID);
      scannerRef.current = instance;

      await instance.start(
        { facingMode: "environment" },
        {
          fps: 10,
          qrbox: { width: 240, height: 240 },
          aspectRatio: 1.0,
        },
        (decodedText) => {
          const now = Date.now();
          if (
            decodedText === lastScanRef.current.text &&
            now - lastScanRef.current.at < 2500
          ) {
            return;
          }
          lastScanRef.current = { text: decodedText, at: now };
          onScanRef.current?.(decodedText);
        },
        () => {
          // ignore per-frame decode misses
        }
      );

      setActive(true);
    } catch (err) {
      await stopScanner();
      setError(
        err?.message ||
          "Could not start camera. Check browser camera permissions or use the short code / token input below."
      );
    } finally {
      setStarting(false);
    }
  };

  useEffect(() => {
    return () => {
      stopScanner();
    };
  }, []);

  return (
    <div className="scanner-box">
      <div className="scanner-header">
        <div>
          <h3>Camera QR Scanner</h3>
          <p className="muted-sm">
            Point camera at student pass QR for instant offline-capable check-in.
          </p>
        </div>
        {!active ? (
          <button
            type="button"
            className="btn btn-primary"
            onClick={startScanner}
            disabled={starting || disabled}
          >
            {starting ? "Starting Camera..." : "Start Camera"}
          </button>
        ) : (
          <button
            type="button"
            className="btn btn-danger"
            onClick={stopScanner}
          >
            Stop Camera
          </button>
        )}
      </div>

      <div
        id={SCANNER_ELEMENT_ID}
        className={`qr-viewport ${active ? "active" : ""}`}
      />

      {!active && !error && (
        <div className="qr-placeholder">
          <span>Camera is off — click Start Camera or enter the 8-character code below</span>
        </div>
      )}

      {error && <div className="inline-error">{error}</div>}
    </div>
  );
}
