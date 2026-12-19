import { useCallback, useEffect, useRef, useState } from "react";
import { Html5Qrcode, Html5QrcodeSupportedFormats } from "html5-qrcode";

const SCANNER_ELEMENT_ID = "xentry-qr-reader";

export default function QrScanner({ onScan, disabled = false, paused = false }) {
  const [active, setActive] = useState(false);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState("");
  const [cameras, setCameras] = useState([]);
  const [selectedCameraId, setSelectedCameraId] = useState("");

  const scannerRef = useRef(null);
  const fileInputRef = useRef(null);
  const lastScanRef = useRef({ text: "", at: 0 });
  const onScanRef = useRef(onScan);
  const pausedRef = useRef(paused);

  useEffect(() => {
    onScanRef.current = onScan;
  }, [onScan]);

  useEffect(() => {
    pausedRef.current = paused;
  }, [paused]);

  const stopScanner = useCallback(async () => {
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
  }, []);

  const startScanner = useCallback(
    async (explicitCameraId = null) => {
      if (starting || disabled) return;
      setError("");
      setStarting(true);

      // Ensure any previous instance is fully stopped first
      if (scannerRef.current) {
        await stopScanner();
      }

      try {
        // Discover available cameras for reliable desktop & mobile support
        let availableCameras = cameras;
        if (!availableCameras.length) {
          try {
            availableCameras = await Html5Qrcode.getCameras();
            setCameras(availableCameras);
          } catch {
            availableCameras = [];
          }
        }

        let cameraConfig;
        const targetId = explicitCameraId || selectedCameraId;

        if (targetId) {
          cameraConfig = targetId;
        } else if (availableCameras.length > 0) {
          // Prefer rear/back camera on phones, otherwise first available webcam
          const rearCam = availableCameras.find((c) =>
            /back|rear|environment/i.test(c.label || "")
          );
          const chosen = rearCam || availableCameras[0];
          setSelectedCameraId(chosen.id);
          cameraConfig = chosen.id;
        } else {
          cameraConfig = { facingMode: "environment" };
        }

        const instance = new Html5Qrcode(SCANNER_ELEMENT_ID, {
          formatsToSupport: [Html5QrcodeSupportedFormats.QR_CODE],
          experimentalFeatures: {
            useBarCodeDetectorIfSupported: true,
          },
          verbose: false,
        });
        scannerRef.current = instance;

        // No qrbox & no forced aspectRatio -> scans the ENTIRE HD camera frame anywhere!
        const scanConfig = {
          fps: 15,
          disableFlip: false,
          videoConstraints: {
            ...(typeof cameraConfig === "string"
              ? { deviceId: { exact: cameraConfig } }
              : cameraConfig),
            width: { ideal: 1280 },
            height: { ideal: 720 },
          },
        };

        await instance.start(
          cameraConfig,
          scanConfig,
          (decodedText) => {
            // Pause detection while the result pop-up modal is open
            if (pausedRef.current) return;

            const now = Date.now();
            if (
              decodedText === lastScanRef.current.text &&
              now - lastScanRef.current.at < 2000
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
            "Could not start camera. Allow camera access in your browser, or use Upload QR Image / Short Code below."
        );
      } finally {
        setStarting(false);
      }
    },
    [starting, disabled, cameras, selectedCameraId, stopScanner]
  );

  const handleCameraSwitch = async (newCameraId) => {
    setSelectedCameraId(newCameraId);
    if (active) {
      await stopScanner();
      await startScanner(newCameraId);
    }
  };

  const handleImageUpload = async (e) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;

    setError("");
    try {
      const wasActive = active;
      if (wasActive) {
        await stopScanner();
      }
      const tempScanner = new Html5Qrcode(SCANNER_ELEMENT_ID, {
        formatsToSupport: [Html5QrcodeSupportedFormats.QR_CODE],
        experimentalFeatures: { useBarCodeDetectorIfSupported: true },
        verbose: false,
      });
      const decodedText = await tempScanner.scanFile(file, false);
      await tempScanner.clear();
      onScanRef.current?.(decodedText);
      if (wasActive) {
        await startScanner();
      }
    } catch {
      setError("Could not detect a valid QR code in that image.");
    }
  };

  useEffect(() => {
    return () => {
      stopScanner();
    };
  }, [stopScanner]);

  return (
    <div className="scanner-box">
      <div className="scanner-header">
        <div>
          <h3>Full-Frame Camera QR Scanner</h3>
          <p className="muted-sm">
            Scans anywhere inside the camera view — no need to align inside a fixed box.
          </p>
        </div>
        <div className="scanner-actions">
          <input
            ref={fileInputRef}
            type="file"
            accept="image/*"
            style={{ display: "none" }}
            onChange={handleImageUpload}
          />
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => fileInputRef.current?.click()}
            disabled={disabled}
            title="Scan a QR code from a screenshot or image file"
          >
            Scan Image
          </button>
          {!active ? (
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => startScanner()}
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
      </div>

      {cameras.length > 1 && (
        <div className="camera-select-row">
          <label htmlFor="camera-select" className="muted-sm">
            Camera:
          </label>
          <select
            id="camera-select"
            value={selectedCameraId}
            onChange={(e) => handleCameraSwitch(e.target.value)}
          >
            {cameras.map((cam, idx) => (
              <option key={cam.id} value={cam.id}>
                {cam.label || `Camera ${idx + 1}`}
              </option>
            ))}
          </select>
        </div>
      )}

      <div className={`qr-viewport-wrap ${active ? "active" : ""}`}>
        <div
          id={SCANNER_ELEMENT_ID}
          className={`qr-viewport ${active ? "active" : ""}`}
        />
        {active && (
          <div className={`scan-status-bar ${paused ? "paused" : ""}`}>
            <span className="scan-pulse" />
            {paused
              ? "Scanner paused while viewing result..."
              : "Scanning full camera frame — hold QR anywhere in view"}
          </div>
        )}
      </div>

      {!active && !error && (
        <div className="qr-placeholder">
          <span>
            Camera is off — click <strong>Start Camera</strong>, upload a QR image, or
            enter the 8-character code below
          </span>
        </div>
      )}

      {error && <div className="inline-error">{error}</div>}
    </div>
  );
}
