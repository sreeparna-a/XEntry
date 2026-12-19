import { useCallback, useEffect, useRef, useState } from "react";
import { prepareZXingModule, readBarcodes } from "zxing-wasm/reader";
import zxingReaderWasmUrl from "zxing-wasm/reader/zxing_reader.wasm?url";

// Pre-load the ZXing-C++ WebAssembly binary immediately so camera startup has zero cold-start lag.
prepareZXingModule({
  overrides: {
    locateFile: (path, prefix) => {
      if (path.endsWith(".wasm")) return zxingReaderWasmUrl;
      return prefix + path;
    },
  },
  fireImmediately: true,
});

const LIVE_READER_OPTIONS = {
  formats: ["QRCode"],
  tryHarder: true,
  tryRotate: true,
  tryInvert: true,
  tryDownscale: true,
  tryDenoise: false,
  maxNumberOfSymbols: 1,
};

const HARD_READER_OPTIONS = {
  ...LIVE_READER_OPTIONS,
  tryDenoise: true,
  downscaleFactor: 2,
};

const MAX_DECODE_DIM = 960;
const SAME_CODE_DEBOUNCE_MS = 1500;

async function createNativeDetector() {
  if (typeof window === "undefined" || !("BarcodeDetector" in window)) {
    return null;
  }
  try {
    const supported = await window.BarcodeDetector.getSupportedFormats();
    if (Array.isArray(supported) && supported.includes("qr_code")) {
      return new window.BarcodeDetector({ formats: ["qr_code"] });
    }
  } catch {
    // Fall back cleanly to ZXing-C++ WASM
  }
  return null;
}

function extractCornerPoints(result, scaleX = 1, scaleY = 1, mirrored = false, frameWidth = 0) {
  if (!result) return null;

  let pts = null;
  if (Array.isArray(result.cornerPoints) && result.cornerPoints.length >= 4) {
    pts = result.cornerPoints.map((p) => ({ x: p.x * scaleX, y: p.y * scaleY }));
  } else if (result.position) {
    const { topLeft, topRight, bottomRight, bottomLeft } = result.position;
    if (topLeft && topRight && bottomRight && bottomLeft) {
      pts = [topLeft, topRight, bottomRight, bottomLeft].map((p) => ({
        x: p.x * scaleX,
        y: p.y * scaleY,
      }));
    }
  }

  if (pts && mirrored && frameWidth > 0) {
    return pts.map((p) => ({ x: frameWidth - p.x, y: p.y }));
  }
  return pts;
}

export default function QrScanner({ onScan, disabled = false, paused = false }) {
  const [active, setActive] = useState(false);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState("");
  const [cameras, setCameras] = useState([]);
  const [selectedCameraId, setSelectedCameraId] = useState("");
  const [torchSupported, setTorchSupported] = useState(false);
  const [torchOn, setTorchOn] = useState(false);
  const [zoomRange, setZoomRange] = useState(null); // { min, max, step }
  const [zoomValue, setZoomValue] = useState(1);

  const videoRef = useRef(null);
  const overlayCanvasRef = useRef(null);
  const workCanvasRef = useRef(null);
  const streamRef = useRef(null);
  const trackRef = useRef(null);
  const rafRef = useRef(null);
  const nativeDetectorRef = useRef(null);
  const decodingRef = useRef(false);
  const frameCountRef = useRef(0);
  const overlayTimeoutRef = useRef(null);
  const fileInputRef = useRef(null);
  const lastScanRef = useRef({ text: "", at: 0 });
  const onScanRef = useRef(onScan);
  const pausedRef = useRef(paused);
  const activeRef = useRef(false);

  useEffect(() => {
    onScanRef.current = onScan;
  }, [onScan]);

  useEffect(() => {
    pausedRef.current = paused;
  }, [paused]);

  const clearOverlay = useCallback(() => {
    const overlay = overlayCanvasRef.current;
    if (!overlay) return;
    const ctx = overlay.getContext("2d");
    if (ctx) {
      ctx.clearRect(0, 0, overlay.width, overlay.height);
    }
  }, []);

  const drawDetectionOverlay = useCallback(
    (points, videoWidth, videoHeight) => {
      const overlay = overlayCanvasRef.current;
      if (!overlay || !points || points.length < 4 || !videoWidth || !videoHeight) {
        return;
      }

      if (overlay.width !== videoWidth || overlay.height !== videoHeight) {
        overlay.width = videoWidth;
        overlay.height = videoHeight;
      }

      const ctx = overlay.getContext("2d");
      if (!ctx) return;

      ctx.clearRect(0, 0, overlay.width, overlay.height);
      ctx.save();
      ctx.beginPath();
      ctx.moveTo(points[0].x, points[0].y);
      for (let i = 1; i < points.length; i++) {
        ctx.lineTo(points[i].x, points[i].y);
      }
      ctx.closePath();
      ctx.fillStyle = "rgba(34, 197, 94, 0.22)";
      ctx.fill();
      ctx.lineWidth = Math.max(4, Math.round(videoWidth / 220));
      ctx.strokeStyle = "#22c55e";
      ctx.lineJoin = "round";
      ctx.stroke();

      // Highlight the 4 QR corners
      ctx.fillStyle = "#86efac";
      const radius = Math.max(5, Math.round(videoWidth / 180));
      for (const p of points) {
        ctx.beginPath();
        ctx.arc(p.x, p.y, radius, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();

      if (overlayTimeoutRef.current) {
        clearTimeout(overlayTimeoutRef.current);
      }
      overlayTimeoutRef.current = setTimeout(() => {
        clearOverlay();
      }, 450);
    },
    [clearOverlay]
  );

  const emitDecodedText = useCallback((decodedText) => {
    const clean = (decodedText || "").trim();
    if (!clean) return;

    const now = Date.now();
    if (
      clean === lastScanRef.current.text &&
      now - lastScanRef.current.at < SAME_CODE_DEBOUNCE_MS
    ) {
      return;
    }

    lastScanRef.current = { text: clean, at: now };
    onScanRef.current?.(clean);
  }, []);

  const stopScanner = useCallback(async () => {
    activeRef.current = false;
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (overlayTimeoutRef.current) {
      clearTimeout(overlayTimeoutRef.current);
      overlayTimeoutRef.current = null;
    }
    decodingRef.current = false;

    const stream = streamRef.current;
    streamRef.current = null;
    trackRef.current = null;

    if (stream) {
      for (const track of stream.getTracks()) {
        try {
          track.stop();
        } catch {
          // ignore
        }
      }
    }

    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }

    clearOverlay();
    setActive(false);
    setStarting(false);
    setTorchSupported(false);
    setTorchOn(false);
    setZoomRange(null);
    setZoomValue(1);
  }, [clearOverlay]);

  const decodeCurrentFrame = useCallback(async () => {
    const video = videoRef.current;
    if (
      !activeRef.current ||
      pausedRef.current ||
      decodingRef.current ||
      !video ||
      video.readyState < 2 ||
      video.videoWidth === 0 ||
      video.videoHeight === 0
    ) {
      return;
    }

    decodingRef.current = true;
    frameCountRef.current += 1;
    const frameIndex = frameCountRef.current;

    try {
      const vw = video.videoWidth;
      const vh = video.videoHeight;

      // Pass 1: Hardware-accelerated native BarcodeDetector (zero-copy, <5ms)
      if (nativeDetectorRef.current) {
        try {
          const nativeResults = await nativeDetectorRef.current.detect(video);
          const match = nativeResults?.find((r) => r?.rawValue);
          if (match) {
            const pts = extractCornerPoints(match, 1, 1);
            drawDetectionOverlay(pts, vw, vh);
            emitDecodedText(match.rawValue);
            return;
          }
        } catch {
          // Continue to ZXing-C++ WASM fallback
        }
      }

      // Pass 2: ZXing-C++ WASM (handles steep angles, 360° rotation, perspective skew, inverted QR)
      let workCanvas = workCanvasRef.current;
      if (!workCanvas) {
        workCanvas = document.createElement("canvas");
        workCanvasRef.current = workCanvas;
      }

      const scale = Math.min(1, MAX_DECODE_DIM / Math.max(vw, vh));
      const dw = Math.max(1, Math.round(vw * scale));
      const dh = Math.max(1, Math.round(vh * scale));

      if (workCanvas.width !== dw || workCanvas.height !== dh) {
        workCanvas.width = dw;
        workCanvas.height = dh;
      }

      const ctx = workCanvas.getContext("2d", { willReadFrequently: true });
      if (!ctx) return;

      // Every 6th miss, also try horizontally flipped frame for mirrored laptop webcams
      const tryMirrored = frameIndex % 6 === 0;
      ctx.save();
      if (tryMirrored) {
        ctx.translate(dw, 0);
        ctx.scale(-1, 1);
      }
      ctx.drawImage(video, 0, 0, dw, dh);
      ctx.restore();

      const imageData = ctx.getImageData(0, 0, dw, dh);
      const options = frameIndex % 4 === 0 ? HARD_READER_OPTIONS : LIVE_READER_OPTIONS;
      const results = await readBarcodes(imageData, options);
      const hit = results?.find((r) => r?.isValid && r?.text);

      if (hit) {
        const pts = extractCornerPoints(hit, vw / dw, vh / dh, tryMirrored, vw);
        drawDetectionOverlay(pts, vw, vh);
        emitDecodedText(hit.text);
        return;
      }

      // Pass 3 (every 5th miss): Higher-res center crop for distant/small QR codes
      if (frameIndex % 5 === 0 && scale < 0.95) {
        const cropW = Math.round(vw * 0.65);
        const cropH = Math.round(vh * 0.65);
        const cropX = Math.round((vw - cropW) / 2);
        const cropY = Math.round((vh - cropH) / 2);

        const cScale = Math.min(1, MAX_DECODE_DIM / Math.max(cropW, cropH));
        const cdw = Math.max(1, Math.round(cropW * cScale));
        const cdh = Math.max(1, Math.round(cropH * cScale));

        if (workCanvas.width !== cdw || workCanvas.height !== cdh) {
          workCanvas.width = cdw;
          workCanvas.height = cdh;
        }

        ctx.drawImage(video, cropX, cropY, cropW, cropH, 0, 0, cdw, cdh);
        const cropData = ctx.getImageData(0, 0, cdw, cdh);
        const cropResults = await readBarcodes(cropData, LIVE_READER_OPTIONS);
        const cropHit = cropResults?.find((r) => r?.isValid && r?.text);

        if (cropHit) {
          const rawPts = extractCornerPoints(cropHit, cropW / cdw, cropH / cdh);
          const shiftedPts = rawPts?.map((p) => ({ x: p.x + cropX, y: p.y + cropY }));
          drawDetectionOverlay(shiftedPts, vw, vh);
          emitDecodedText(cropHit.text);
        }
      }
    } catch {
      // ignore transient frame decode errors
    } finally {
      decodingRef.current = false;
    }
  }, [drawDetectionOverlay, emitDecodedText]);

  const startDecodeLoop = useCallback(() => {
    let lastAttempt = 0;

    const tick = (ts) => {
      if (!activeRef.current) return;
      // Target ~30 decode cycles/sec max; never overlaps thanks to decodingRef
      if (ts - lastAttempt >= 30 && !decodingRef.current && !pausedRef.current) {
        lastAttempt = ts;
        decodeCurrentFrame();
      }
      rafRef.current = requestAnimationFrame(tick);
    };

    rafRef.current = requestAnimationFrame(tick);
  }, [decodeCurrentFrame]);

  const applyCameraOptimizations = useCallback(async (track) => {
    if (!track || typeof track.getCapabilities !== "function") return;
    try {
      const caps = track.getCapabilities();
      const advanced = [];

      if (Array.isArray(caps.focusMode) && caps.focusMode.includes("continuous")) {
        advanced.push({ focusMode: "continuous" });
      }
      if (Array.isArray(caps.exposureMode) && caps.exposureMode.includes("continuous")) {
        advanced.push({ exposureMode: "continuous" });
      }
      if (
        Array.isArray(caps.whiteBalanceMode) &&
        caps.whiteBalanceMode.includes("continuous")
      ) {
        advanced.push({ whiteBalanceMode: "continuous" });
      }

      if (advanced.length > 0) {
        await track.applyConstraints({ advanced }).catch(() => {});
      }

      if (caps.torch) {
        setTorchSupported(true);
      }

      if (caps.zoom && typeof caps.zoom.min === "number" && typeof caps.zoom.max === "number") {
        const cappedMax = Math.min(caps.zoom.max, 4);
        if (cappedMax > caps.zoom.min) {
          const settings = track.getSettings?.() || {};
          setZoomRange({
            min: caps.zoom.min,
            max: cappedMax,
            step: caps.zoom.step || 0.1,
          });
          setZoomValue(settings.zoom || caps.zoom.min);
        }
      }
    } catch {
      // Device does not expose advanced capabilities
    }
  }, []);

  const refreshCameraList = useCallback(async () => {
    if (!navigator.mediaDevices?.enumerateDevices) return [];
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const videoInputs = devices.filter((d) => d.kind === "videoinput");
      setCameras(videoInputs);
      return videoInputs;
    } catch {
      return [];
    }
  }, []);

  const startScanner = useCallback(
    async (explicitCameraId = null) => {
      if (starting || disabled) return;
      if (!navigator.mediaDevices?.getUserMedia) {
        setError(
          "Camera API is not available in this browser context. Use HTTPS or localhost, or upload a QR image below."
        );
        return;
      }

      setError("");
      setStarting(true);

      if (streamRef.current) {
        await stopScanner();
      }

      try {
        if (!nativeDetectorRef.current) {
          nativeDetectorRef.current = await createNativeDetector();
        }

        const targetId = explicitCameraId || selectedCameraId;
        const primaryVideoConstraints = {
          ...(targetId
            ? { deviceId: { exact: targetId } }
            : { facingMode: { ideal: "environment" } }),
          width: { ideal: 1920, min: 640 },
          height: { ideal: 1080, min: 480 },
          frameRate: { ideal: 30 },
        };

        let stream;
        try {
          stream = await navigator.mediaDevices.getUserMedia({
            video: primaryVideoConstraints,
            audio: false,
          });
        } catch {
          // Fallback for devices that reject HD or exact constraints
          stream = await navigator.mediaDevices.getUserMedia({
            video: targetId
              ? { deviceId: { exact: targetId } }
              : { facingMode: "environment" },
            audio: false,
          });
        }

        streamRef.current = stream;
        const videoTrack = stream.getVideoTracks()[0] || null;
        trackRef.current = videoTrack;

        const video = videoRef.current;
        if (!video) {
          throw new Error("Video viewport element is not mounted.");
        }

        video.srcObject = stream;
        await video.play();

        await applyCameraOptimizations(videoTrack);

        // Populate camera list after permission is granted so labels are available
        const list = await refreshCameraList();
        const activeDeviceId = videoTrack?.getSettings?.()?.deviceId;
        if (activeDeviceId) {
          setSelectedCameraId(activeDeviceId);
        } else if (!targetId && list.length > 0) {
          const rear = list.find((c) => /back|rear|environment/i.test(c.label || ""));
          setSelectedCameraId((rear || list[0]).deviceId);
        }

        frameCountRef.current = 0;
        activeRef.current = true;
        setActive(true);
        startDecodeLoop();
      } catch (err) {
        await stopScanner();
        setError(
          err?.message ||
            "Could not start camera. Allow camera access in your browser, or use Scan Image / Short Code below."
        );
      } finally {
        setStarting(false);
      }
    },
    [
      starting,
      disabled,
      selectedCameraId,
      stopScanner,
      applyCameraOptimizations,
      refreshCameraList,
      startDecodeLoop,
    ]
  );

  const handleCameraSwitch = async (newCameraId) => {
    setSelectedCameraId(newCameraId);
    if (active) {
      await stopScanner();
      await startScanner(newCameraId);
    }
  };

  const handleToggleTorch = async () => {
    const track = trackRef.current;
    if (!track || !torchSupported) return;
    const next = !torchOn;
    try {
      await track.applyConstraints({ advanced: [{ torch: next }] });
      setTorchOn(next);
    } catch {
      // ignore unsupported torch toggle
    }
  };

  const handleZoomChange = async (nextZoom) => {
    setZoomValue(nextZoom);
    const track = trackRef.current;
    if (!track || !zoomRange) return;
    try {
      await track.applyConstraints({ advanced: [{ zoom: nextZoom }] });
    } catch {
      // ignore unsupported zoom change
    }
  };

  const handleTapToFocus = async () => {
    const track = trackRef.current;
    if (!track || typeof track.getCapabilities !== "function") return;
    try {
      const caps = track.getCapabilities();
      if (Array.isArray(caps.focusMode)) {
        if (caps.focusMode.includes("single-shot")) {
          await track.applyConstraints({ advanced: [{ focusMode: "single-shot" }] });
        }
        if (caps.focusMode.includes("continuous")) {
          setTimeout(() => {
            track
              .applyConstraints({ advanced: [{ focusMode: "continuous" }] })
              .catch(() => {});
          }, 300);
        }
      }
    } catch {
      // ignore if device doesn't support focus re-trigger
    }
  };

  const handleImageUpload = async (e) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;

    setError("");
    try {
      // Pass 1: ZXing-C++ WASM directly on image blob (handles any angle/rotation/inversion)
      const results = await readBarcodes(file, HARD_READER_OPTIONS);
      const hit = results?.find((r) => r?.isValid && r?.text);
      if (hit) {
        onScanRef.current?.(hit.text.trim());
        return;
      }

      // Pass 2: Native BarcodeDetector fallback on ImageBitmap
      if (!nativeDetectorRef.current) {
        nativeDetectorRef.current = await createNativeDetector();
      }
      if (nativeDetectorRef.current && "createImageBitmap" in window) {
        const bitmap = await createImageBitmap(file);
        try {
          const nativeRes = await nativeDetectorRef.current.detect(bitmap);
          const match = nativeRes?.find((r) => r?.rawValue);
          if (match) {
            onScanRef.current?.(match.rawValue.trim());
            return;
          }
        } finally {
          bitmap.close?.();
        }
      }

      setError("Could not detect a valid QR code in that image.");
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
          <h3>QR Scanner</h3>
          <p className="muted-sm">
            Hold a QR code anywhere in the camera view to scan.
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
          {active && torchSupported && (
            <button
              type="button"
              className={`btn btn-sm ${torchOn ? "btn-warning" : "btn-secondary"}`}
              onClick={handleToggleTorch}
              title="Toggle camera flashlight for low-light halls"
            >
              {torchOn ? "Flash On" : "Flash"}
            </button>
          )}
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
              <option key={cam.deviceId} value={cam.deviceId}>
                {cam.label || `Camera ${idx + 1}`}
              </option>
            ))}
          </select>
        </div>
      )}

      {active && zoomRange && (
        <div className="camera-zoom-row">
          <label htmlFor="camera-zoom" className="muted-sm">
            Zoom ({zoomValue.toFixed(1)}x)
          </label>
          <input
            id="camera-zoom"
            type="range"
            min={zoomRange.min}
            max={zoomRange.max}
            step={zoomRange.step}
            value={zoomValue}
            onChange={(e) => handleZoomChange(Number(e.target.value))}
          />
        </div>
      )}

      <div
        className={`qr-viewport-wrap ${active ? "active" : ""}`}
        style={{ display: active || starting ? "block" : "none" }}
      >
        <div
          className={`qr-viewport ${active ? "active" : ""}`}
          onClick={handleTapToFocus}
          title="Tap to refocus camera"
        >
          <video
            ref={videoRef}
            className="qr-video"
            playsInline
            muted
            autoPlay
          />
          <canvas ref={overlayCanvasRef} className="qr-overlay" />
        </div>
        {active && (
          <div className={`scan-status-bar ${paused ? "paused" : ""}`}>
            <span className="scan-pulse" />
            {paused
              ? "Scanner paused while viewing result..."
              : "Scanning — hold QR code anywhere in view (tap video to refocus)"}
          </div>
        )}
      </div>

      {!active && !starting && !error && (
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
